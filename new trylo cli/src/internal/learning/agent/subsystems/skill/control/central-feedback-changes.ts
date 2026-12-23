import type { BoardState } from "../../../../control/state.js";
import type { ContentDomainFeedbackChange } from "../../../../../integration/learning-content/sources/domain-feedback.js";
import { readBoundLifecycle, skillFeedbackKind, skillFeedbackRefs } from "./lifecycle.js";

/** Resolve one canonical chain for both navigation and full unit reads. */
export function projectSkillCentralFeedbackChanges(board: BoardState, input: { readonly scope: string }): readonly ContentDomainFeedbackChange[] {
  const parsed = readBoundLifecycle(board, input.scope);
  if (parsed.status !== "ready") throw new Error(parsed.reason);

  return parsed.records.map(({ fact, observation }) => ({ domain: "skill", issueId: observation.issueId, factRef: fact.id,
    unitRef: observation.pendingRef, revisionRef: fact.id, kind: skillFeedbackKind(observation),
    sourceRefs: skillFeedbackRefs(fact.id, observation) }));
}
