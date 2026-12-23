import type { CentralLearningSubject, CentralRuntimeMaterial } from "../../learning/central/runtime/contracts.js";
import { CENTRAL_RUNTIME_LIMITS } from "../../learning/central/runtime/validation.js";
import type { BoardState } from "../../learning/control/state.js";
import { canonicalJson, contentHashOf } from "../../learning/control/hash.js";
import { naturalToolAdvice } from "../learning-allocation/natural-delivery.js";
import { isContentDataSafe } from "../learning-content/content-confidentiality.js";
import { centralNativeSourceRelations } from "./runtime-source-native.js";

type Options = { readonly scope: string; readonly toolWorkspaceId?: string; readonly secrets?: readonly string[] };

function visible(board: BoardState, options: Options, issues: ReadonlySet<string>) {
  return naturalToolAdvice(board, options.scope, options.toolWorkspaceId, issues)
    .filter(row => isContentDataSafe(row, options, options.secrets ?? []));
}

/** A direct handoff can be hidden from the Agent opportunity list. Follow
 * the original question, never other issues from the same domain. */
export function consultDeliveries(board: BoardState, options: Options, subject: CentralLearningSubject) {
  if (!options.toolWorkspaceId || !board.toolUses?.length || subject.plane === "user") return [];
  if (subject.plane === "central" && board.tombstones.some(row => row.entityId === subject.questionRef)) return [];
  const issues = (board.learningIssues ?? []).filter(issue => issue.scope === options.scope
    && issue.reports.some(row => "subsystem" in row.source && row.source.subsystem === "tool"));
  const { subjectsByIssue } = centralNativeSourceRelations(board, options.scope, issues, { subjects: [subject], sourceRefs: [] });
  return visible(board, options, new Set(subjectsByIssue.keys()));
}

const shortAdvice = {
  retain_without_extra_spend: "retain",
  consider_implementation_review: "check code",
  review_delivery_before_rebuild: "check usage",
  wait_for_acceptance: "wait",
  compare_conditions_before_spending: "compare",
  withhold_inactive_version: "inactive",
} as const;

export function deliveryHints(board: BoardState, options: Options, issues: ReadonlySet<string>) {
  const hints = new Map<string, string>();
  for (const row of visible(board, options, issues)) {
    const text = `observed:${shortAdvice[row.suggestion]}`;
    const prior = hints.get(row.issueId);
    hints.set(row.issueId, prior && prior !== text ? "observed:compare" : text);
  }
  return hints;
}

export function deliveryMaterials(board: BoardState, options: Options, issues: ReadonlySet<string>): CentralRuntimeMaterial[] {
  return visible(board, options, issues).map(row => {
    const text = canonicalJson({ role: "natural_delivery_advice_only", naturalDelivery: [row] });
    // An optional synopsis never consumes a native revision or claims the body was read.
    return { ref: `runtime-agent-advice:${contentHashOf(text)}`, kind: "numerical_advice", text, sourceRefs: [row.issueId] };
  });
}

export function withDeliveryAdvice(material: CentralRuntimeMaterial, rows: ReturnType<typeof consultDeliveries>) {
  if (!rows.length) return material;

  const original = JSON.parse(material.text);
  const included: typeof rows = [];
  const render = () => canonicalJson({ ...original, naturalDelivery: included, omittedDeliveries: rows.length - included.length });
  for (const row of rows) {
    included.push(row);
    if (render().length > CENTRAL_RUNTIME_LIMITS.textChars) {
      included.pop();
      break;
    }
  }
  if (!included.length) return material;
  const text = render();
  return { ...material, text, ref: `runtime-agent-advice:${contentHashOf(text)}` };
}
