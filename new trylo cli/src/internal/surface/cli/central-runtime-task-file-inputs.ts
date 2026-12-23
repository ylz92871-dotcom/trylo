import path from "node:path";
import type { SessionRecord } from "../../ports/session.js";
import { isTranscriptItem } from "../../protocol/transcript.js";
import { parseJournalEnvelope } from "../../protocol/validate.js";
import { isPublicToolResultManifest } from "../../protocol/public-tool-result.js";
import { redactSecretShapes } from "../../protocol/redact.js";
import { canonicalRoot, isInside, resolveInsideWorkspace } from "../../adapters/tools/shared/workspace.js";
import { contentHashOf } from "../../learning/control/hash.js";
import { sessionContentAddress, type SessionContentLocator } from "../../integration/learning-content/sources/session-address.js";
import { sessionContentRecordView } from "../../integration/learning-content/sources/session-decode.js";
import { projectContentSourceText } from "../../integration/learning-content/sources/source-text-view.js";
import { isContentValueCredentialSafe } from "../../integration/learning-content/content-confidentiality-leaf.js";
import type { ToolObservedInput } from "../../learning/agent/subsystems/tool/runtime/index.js";
import type { CliContext } from "./context.js";
import { validJournalTime, type Journal, type RuntimeSessionMaterialsOptions, type Turn } from "./central-runtime-session-projection.js";

export type RuntimeToolTaskInputAnchor = { readonly turnId: string; readonly contentHash: string; readonly createdAt: string };
type CompleteFileResult = { readonly path: string; readonly content: string };

/** The built-in read publishes its file bytes separately from display headers and local rules. */
export function originalTaskFileInputs(journal: Journal, turn: Turn, anchor: RuntimeToolTaskInputAnchor,
  options: RuntimeSessionMaterialsOptions): readonly ToolObservedInput[] {
  const input = journal.view.records[turn.inputSequence];
  const task = input?.type === "turn_input" || input?.type === "transcript_item" && input.payload.kind === "user" ? input.payload.text : undefined;
  if (typeof task !== "string" || contentHashOf(task) !== anchor.contentHash || !validJournalTime(anchor.createdAt)) return [];

  const cutoff = Date.parse(anchor.createdAt);
  const calls = new Map<string, { readonly path: string; readonly sequence: number } | undefined>();
  const outputs = new Map<string, SessionRecord | undefined>();
  const results = new Map<string, { readonly record: SessionRecord; readonly value: CompleteFileResult;
    readonly locator: SessionContentLocator } | undefined>();

  for (const locator of journal.locators) {
    if (locator.turnId !== turn.turnId || locator.journalSequence <= turn.inputSequence || locator.journalSequence > turn.through) continue;

    const record = journal.view.records[locator.journalSequence]!;
    if (!validJournalTime(record.at) || Date.parse(record.at) > cutoff) continue;

    if (record.type === "transcript_item" && isTranscriptItem(record.payload)) {
      const item = record.payload;
      if (item.kind === "tool_call") {
        const path = item.name === "read_file" ? item.arguments.path : undefined;
        calls.set(item.toolCallId, calls.has(item.toolCallId) || typeof path !== "string" ? undefined : { path, sequence: record.sequence });
      }
      if (item.kind === "tool_result") {
        const complete = item.name === "read_file" && item.outcome === "succeeded" && !item.truncated;
        outputs.set(item.toolCallId, outputs.has(item.toolCallId) || !complete ? undefined : record);
      }
    } else if (record.type === "envelope") {
      const result = logicalToolResult(record, locator);
      if (result === undefined || typeof result.toolCallId !== "string") continue;

      const value = result.status === "succeeded" && result.truncated === false ? completeFileResult(result.value) : undefined;
      results.set(result.toolCallId, results.has(result.toolCallId) || value === undefined ? undefined : { record, value, locator });
    }
  }

  const observations: ToolObservedInput[] = [], seen = new Set<string>();
  for (const [toolCallId, result] of [...results].reverse()) {
    const call = calls.get(toolCallId), output = outputs.get(toolCallId);
    if (result === undefined || call === undefined || output === undefined || result.value.path !== call.path
      || call.sequence >= output.sequence || call.sequence >= result.record.sequence) continue;

    const filePath = workspaceInputPath(options.ctx, result.value.path);
    if (filePath === undefined) continue;

    const text = result.value.content;
    const source = text === output.payload.output ? output : result.record;
    const sourceRef = sessionContentAddress({ sessionId: journal.sessionId, turnId: turn.turnId, journalSequence: source.sequence });
    const contentHash = contentHashOf(text), key = contentHashOf([filePath, contentHash]);
    const observation = { sourceRef, toolCallId, path: filePath, contentHash, text };
    const secrets = options.secrets ?? [];
    if (seen.has(key) || !isContentValueCredentialSafe(observation, secrets) || !structuredFileCredentialsSafe(text, secrets)) continue;

    // Preserve exact bytes only if the existing public view can expose them.
    const view = sessionContentRecordView(source, options.ctx.cwd, options.secrets, undefined,
      source === result.record ? result.locator.publicText : undefined);
    if (view === undefined || projectContentSourceText({ ...view.record, text }, options.secrets).changed
      || projectContentSourceText({ ...view.record, text: filePath }, options.secrets).changed) continue;

    seen.add(key);
    observations.push(observation);
  }
  return observations.sort((left, right) => Number(task.includes(right.path)) - Number(task.includes(left.path)));
}

/** Apply existing workspace-only tool containment to the recorded request. */
function workspaceInputPath(ctx: CliContext, requested: string): string | undefined {
  const absolute = path.isAbsolute(requested);
  if (!absolute && path.win32.parse(requested).root !== "") return undefined;

  const target = resolveInsideWorkspace(ctx.cwd, requested);
  const portable = requested.replaceAll("\\", path.sep);
  if (!target.ok || portable !== requested && !resolveInsideWorkspace(ctx.cwd, portable).ok) return undefined;

  const physicalRoot = canonicalRoot(ctx.cwd);
  if (!knownAncestorInside(ctx.realPath, physicalRoot, target.absolutePath)) return undefined;
  if (!absolute) return requested;

  const rootRelative = isInside(ctx.cwd, requested)
    ? path.relative(ctx.cwd, requested) : path.relative(physicalRoot, target.absolutePath);
  return rootRelative.split(path.sep).join("/");
}

function knownAncestorInside(realPath: CliContext["realPath"], root: string, target: string): boolean {
  if (realPath === undefined) return true;

  // The old file may be gone while its parent is still an identifiable junction.
  for (let ancestor = target; path.relative(root, ancestor) !== ""; ancestor = path.dirname(ancestor)) {
    if (!isInside(root, ancestor)) return false;

    const physical = realPath(ancestor);
    if (physical !== undefined) return isInside(root, physical);
  }
  return true;
}

/** Compare decoded key/value pairs through the existing exact secret vocabulary. */
function structuredFileCredentialsSafe(text: string, secrets: readonly string[]): boolean {
  let decoded: unknown;
  try { decoded = JSON.parse(text.replace(/^\uFEFF/u, "")); }
  catch (error) {
    if (error instanceof SyntaxError) return true; // The file may be plain non-JSON data.
    throw error;
  }

  if (!isContentValueCredentialSafe(decoded, secrets)) return false;

  const pending = [decoded];
  while (pending.length > 0) {
    const current = pending.pop();
    if (Array.isArray(current)) pending.push(...current);
    else if (object(current)) {
      for (const [key, value] of Object.entries(current)) {
        const label = key.trim();
        if (typeof value === "string" && value.trim() && /^[a-z_-]+$/iu.test(label) && redactSecretShapes(`${label}=value`) === "[secret]") return false;
        pending.push(value);
      }
    }
  }
  return true;
}

function completeFileResult(value: unknown): CompleteFileResult | undefined {
  if (!object(value) || typeof value.path !== "string" || typeof value.content !== "string"
    || value.truncatedBytes !== false || value.truncatedLines !== false || value.nextOffset !== undefined
    || typeof value.totalLines !== "number" || !Number.isSafeInteger(value.totalLines) || value.totalLines < 0
    || value.startLine !== (value.totalLines === 0 ? 0 : 1) || value.endLine !== value.totalLines) return undefined;

  return { path: value.path, content: value.content };
}

function logicalToolResult(record: SessionRecord, locator: SessionContentLocator): Record<string, unknown> | undefined {
  const parsed = parseJournalEnvelope(record.payload.envelope);
  if (!parsed.ok || parsed.envelope.kind !== "tool_result" || parsed.envelope.producerId !== "loop") return undefined;
  if (!isPublicToolResultManifest(parsed.envelope)) return parsed.envelope.payload;
  if (locator.publicText === undefined) return undefined;

  // The original locator has already verified and reassembled the complete result.
  const reassembled: unknown = JSON.parse(locator.publicText);
  return object(reassembled) && object(reassembled.payload) ? reassembled.payload : undefined;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
