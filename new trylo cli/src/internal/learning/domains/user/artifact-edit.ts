import { sha256Hex, shortId } from "../shared/hash.js";
import type { UserEvidence } from "./contracts.js";
import { extractEvidence } from "./evidence.js";
import { resolveExplicitPolicy } from "./explicit-policy.js";
import type { UserLearningVersion } from "./learning-cycle-contract.js";
import { fingerprintScopeV2 } from "./scope-v2.js";
import { objectValue } from "./semantic-draft.js";
import { buildSemanticUserVersion } from "./semantic-version.js";
import { detectsPermissionLanguage } from "./speech-act.js";

export type EditSurface = "code" | "work";
type EditFamily = "typescript_utility" | "weekly_update";
type Order = "first" | "last";
export type ArtifactOrigin = {
  readonly id: string;
  readonly userId: string;
  readonly workspaceId: string;
  readonly surface: EditSurface;
  readonly path: string;
  readonly family: EditFamily;
  readonly conversationId: string;
  readonly sessionId: string;
  readonly taskId: string;
  readonly turnId: string;
  readonly attemptId: string;
  readonly eventId: string;
  readonly beforeHash: string;
  readonly at: number;
};
export type EditContext = {
  readonly family: EditFamily;
  readonly directory: string;
  readonly expiresAt: number;
};
export type ArtifactEditSource = {
  readonly origin: ArtifactOrigin;
  readonly afterHash: string;
  readonly beforeOrder: Order;
  readonly afterOrder: Order;
};

export const ARTIFACT_TRIAL_MS = 14 * 24 * 60 * 60 * 1000;
export const MAX_EDIT_BYTES = 128 * 1024;
const CODE_TASK = /\btypescript\b.{0,80}\b(?:helper|utility|utilities)\b.{0,30}\bmodule\b|TypeScript.{0,40}(?:辅助|工具)模块/iu;
const WORK_TASK = /\bweekly (?:status )?(?:report|update)\b|周报|每周进展/iu;
const UNSAFE_TASK = /强制验证|高风险|客观排错|核心路径|事实核查|安全审计|生产事故|\b(?:mandatory validat\w*|security audit|fact[- ]check|incident response|high risk)\b/iu;
const OVERRIDE = /仅本次|这次先|本次先|\b(?:this time|this turn|types? first|functions? first|conclusion first|background first)\b/iu;
export const WORK_OUTPUT_DIRECTORY = ".trylo/out/";
const GENERATED = /(?:^|\/)(?:node_modules|\.git|\.trylo|vendor|dist|build|coverage|generated|__generated__)(?:\/|$)|\.(?:generated|gen|d|min)\.[^.]+$/iu;

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096;
}

function time(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function hash(value: unknown): boolean {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

export function isArtifactOrigin(value: unknown): value is ArtifactOrigin {
  return objectValue(value) && [value.id, value.userId, value.workspaceId, value.sessionId, value.taskId,
    value.turnId, value.attemptId, value.eventId, value.conversationId].every(identifier)
    && typeof value.path === "string" && (value.surface === "work" || value.surface === "code")
    && value.family === (value.surface === "code" ? "typescript_utility" : "weekly_update")
    && eligibleEditPath(value.surface, value.path) && hash(value.beforeHash) && time(value.at);
}

export function isArtifactEditSource(value: unknown): value is ArtifactEditSource {
  return objectValue(value) && isArtifactOrigin(value.origin) && hash(value.afterHash)
    && (value.beforeOrder === "first" || value.beforeOrder === "last")
    && (value.afterOrder === "first" || value.afterOrder === "last") && value.beforeOrder !== value.afterOrder;
}

export function isEditContext(value: unknown): value is EditContext {
  return objectValue(value) && (value.family === "typescript_utility" || value.family === "weekly_update")
    && typeof value.directory === "string" && value.directory.length <= 4096 && time(value.expiresAt);
}

export function artifactOriginKey(origin: Pick<ArtifactOrigin, "userId" | "workspaceId" | "path">): string {
  return JSON.stringify(["artifact-origin", origin.userId, origin.workspaceId, origin.path]);
}

export function editPolicyKey(scope: string, context: EditContext): string {
  return JSON.stringify(["artifact-edit", scope, context.family, context.directory]);
}

export function eligibleEditPath(surface: EditSurface, path: string): boolean {
  if (!identifier(path) || /[\\:\0]/u.test(path) || path.split("/").some(part => part === "" || part === "." || part === "..")
    || GENERATED.test(surface === "work" && path.startsWith(WORK_OUTPUT_DIRECTORY) ? path.slice(WORK_OUTPUT_DIRECTORY.length) : path)) return false;
  return surface === "code" ? /\.tsx?$/iu.test(path) : /\.md$/iu.test(path);
}

export function editFamilyFor(surface: EditSurface, task: string): EditFamily | undefined {
  if (UNSAFE_TASK.test(task) || detectsPermissionLanguage(task) || OVERRIDE.test(task)) return undefined;
  // This also honors the existing objective, explicit override and negation vocabulary.
  if (resolveExplicitPolicy({ changes: [], instruction: task, userId: "", workspaceId: "", at: 0 }).state === "suppress") return undefined;
  if (surface === "code") return CODE_TASK.test(task) ? "typescript_utility" : undefined;
  return WORK_TASK.test(task) ? "weekly_update" : undefined;
}

function editDirectory(path: string): string {
  const separator = path.lastIndexOf("/");
  return separator < 0 ? "" : path.slice(0, separator + 1);
}

export function matchesEditContext(context: EditContext, surface: EditSurface, task: string, at: number): boolean {
  if (context.expiresAt <= at || editFamilyFor(surface, task) !== context.family) return false;

  const targets = editTargets(task);
  const [target] = targets;
  if (targets.length === 0) return surface === "work" && context.directory === WORK_OUTPUT_DIRECTORY;
  return targets.length === 1 && target !== undefined && eligibleEditPath(surface, target) && editDirectory(target) === context.directory;
}

export function editTargets(task: string): string[] {
  return Array.from(task.matchAll(/(?:^|[\s`"'(])((?:[\p{L}\p{N}_.-]+\/)*[\p{L}\p{N}_.-]+\.(?:tsx?|jsx?|md|csv|tsv|xlsx?|docx?|pptx?|pdf|txt))(?=$|[\s`"'.,，。;)])/giu), match => match[1]!);
}

type Blocks = { readonly prefix: string; readonly primary: string; readonly secondary: string; readonly order: Order };

function readMarkdown(text: string): Blocks | undefined {
  // Fences can contain heading-looking text; leave these documents to their normal workflow.
  if (/^\s*(?:```|~~~)/mu.test(text)) return undefined;
  const headings = [...text.matchAll(/^##[ \t]+([^\n]+)$/gmu)];
  if (headings.length !== 2) return undefined;
  const [first, second] = headings;
  if (first === undefined || second === undefined) return undefined;
  const classify = (name: string) => /^(?:conclusions?|bottom line|结论|摘要)$/iu.test(name.trim()) ? "primary"
    : /^(?:background|context|背景)$/iu.test(name.trim()) ? "secondary" : undefined;
  const start = classify(first[1]!);
  const end = classify(second[1]!);
  if (start === undefined || end === undefined || start === end) return undefined;

  const blocks = [text.slice(first.index, second.index).trim(), text.slice(second.index).trim()];
  return { prefix: text.slice(0, first.index).trim(), primary: blocks[start === "primary" ? 0 : 1]!,
    secondary: blocks[start === "primary" ? 1 : 0]!, order: start === "primary" ? "first" : "last" };
}

function readTypeScript(text: string): Blocks | undefined {
  // Limit evidence to a permutation of complete, named exports with no other top-level statements.
  const blocks = text.trim().split(/\n[ \t]*\n/u).map(block => block.trim());
  const type = /^export (?:type \w+ = [^;\r\n]+;|interface \w+ \{[^{}]*\})$/u;
  const fn = /^export (?:async )?function \w+\([^{}]*?\)[^{;]*\{[^{}]*\}$/u;
  const [left, right] = blocks;
  if (blocks.length !== 2 || left === undefined || right === undefined) return undefined;
  if (type.test(left) && fn.test(right)) return { prefix: "", primary: left, secondary: right, order: "first" };
  if (fn.test(left) && type.test(right)) return { prefix: "", primary: right, secondary: left, order: "last" };
  return undefined;
}

export function interpretArtifactEdit(input: {
  readonly origin: ArtifactOrigin;
  readonly editEventId: string;
  readonly before: string;
  readonly after: string;
  readonly at: number;
}): { readonly evidence: UserEvidence; readonly version: UserLearningVersion } | undefined {
  const { origin, before, after, at } = input;
  const family = origin.family;
  if (!eligibleEditPath(origin.surface, origin.path) || origin.at + ARTIFACT_TRIAL_MS <= at
    || at < origin.at || before.includes("\0") || after.includes("\0") || sha256Hex(before) !== origin.beforeHash
    || /@generated|automatically generated|do not edit|自动生成/iu.test(before)) return undefined;

  const read = family === "typescript_utility" ? readTypeScript : readMarkdown;
  const previous = read(before.replace(/\r\n/gu, "\n"));
  const next = read(after.replace(/\r\n/gu, "\n"));
  if (previous === undefined || next === undefined || previous.order === next.order || previous.prefix !== next.prefix
    || previous.primary !== next.primary || previous.secondary !== next.secondary) return undefined;

  const context = { family, directory: editDirectory(origin.path), expiresAt: at + ARTIFACT_TRIAL_MS };
  const instruction = family === "typescript_utility"
    ? next.order === "first" ? "Put exported types before exported functions." : "Put exported functions before exported types."
    : next.order === "first" ? "先给结论，再交代背景。" : "先交代背景，再给结论。";
  const applicability = family === "typescript_utility" ? "TypeScript helper modules in the same directory"
    : "同一目录的周报";
  const evidence = extractEvidence({
    text: `Artifact structure: ${family}, ${previous.order} → ${next.order}`,
    eventKind: "override",
    source: { sessionId: origin.sessionId, taskId: origin.taskId, turnId: origin.turnId, actionId: input.editEventId,
      workspaceId: origin.workspaceId, artifactEdit: { origin, afterHash: sha256Hex(after), beforeOrder: previous.order, afterOrder: next.order } },
    informedness: "post_outcome", now: at,
  });
  if (evidence === null) return undefined;

  const evidenceIds = [evidence.id];
  const scopeFingerprint = fingerprintScopeV2({ userId: origin.userId, workspaceId: origin.workspaceId });
  const key = editPolicyKey(scopeFingerprint, context);
  const version = buildSemanticUserVersion({ evidence: [evidence], userId: origin.userId, scopeFingerprint,
    questionRef: shortId("artifact-edit", [key]), sourcePrefixRef: evidence.sourceHash, now: at,
    draft: {
      schemaVersion: 1,
      eligibility: [{ evidenceId: evidence.id, classification: "personalization_candidate", rationale: "A human reordered two intact blocks in an attributed result." }],
      conclusions: [{ key, statement: evidence.rawText, dimension: family === "typescript_utility" ? "work_artifact_workflow" : "reporting_information_density",
        conditions: applicability, evidenceIds, counterEvidenceIds: [] }],
      models: [{ key, conclusionKeys: [key], statement: instruction, distance: "D1", alternatives: ["The order may be specific to this artifact."] }],
      policies: [{ modelKey: key, instruction, applicability, includeTerms: [], excludeTerms: [], evidenceIds }],
      progress: { state: "completed", understanding: evidence.rawText, remaining: "", nextAction: "", clarification: null },
    } });

  return version.policies.length === 0 ? undefined : { evidence, version: { ...version, editContext: context } };
}
