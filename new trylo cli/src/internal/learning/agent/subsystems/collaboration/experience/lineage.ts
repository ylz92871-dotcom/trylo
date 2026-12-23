import type { LearningAssetVersion } from "../../../../control/contracts.js";
import { contentHashOf } from "../../../../control/hash.js";
import type { BoardState } from "../../../../control/state.js";
import { publishedTrialHeads } from "../artifacts/trial-heads.js";
import type { CollaborationExperienceContent, PublishExperienceInput } from "./contracts.js";
import { isCollaborationExperienceContent } from "./parse.js";
import { trialSignals } from "./reconsideration.js";

type Family = Pick<PublishExperienceInput, "familyId" | "owner" | "conditions">;

/** Temporary use belongs only to its approved draft and task. A saved revision can narrow the original conditions. */
export function experienceBranch(content: Family): string {
  const draft = content.conditions?.expertDraft;
  return contentHashOf({ owner: content.owner, family: content.familyId,
    ...(draft === undefined ? {} : { draft, scope: content.conditions?.useScope }) });
}

/** A withdrawal ends the trial. It cannot implicitly reinstate a superseded, potentially broader rule. */
function trialHeads(state: BoardState, scope: string) {
  // Historical publishers allowed branches from an older parent. Keep the originally published order.
  return publishedTrialHeads(state, scope, content => isCollaborationExperienceContent(content) ? experienceBranch(content) : undefined);
}

export function liveExperienceAssets(state: BoardState, scope: string): readonly LearningAssetVersion[] {
  return [...trialHeads(state, scope).values()];
}

function practiceIdentity(content: CollaborationExperienceContent): string {
  const { sourceRefs: _references, parentVersionId: _parent, focusRevision: _revision, ...practice } = content;
  return contentHashOf(practice);
}

/** Only new publications go through this check. Board replay keeps its original validity rules. */
export function experienceRevisionIssue(state: BoardState, scope: string, content: CollaborationExperienceContent): string | undefined {
  const digest = contentHashOf(content);
  const existing = state.assets.find(asset => asset.scope === scope && asset.contentHash === digest);
  const head = trialHeads(state, scope).get(experienceBranch(content));
  if (existing) {
    if (head?.versionId === existing.versionId) return undefined;
    if (head && state.assets.indexOf(head) > state.assets.indexOf(existing)) return "experience_sources_invalid";
    // Retry an interrupted publication from quarantine. Completed or withdrawn versions cannot be republished as new.
    if (!state.proposals.some(p => p.proposalId === existing.createdFromProposalId && p.lifecycle === "quarantined")
      || state.tombstones.some(t => t.entityId === existing.versionId || t.entityId === existing.createdFromProposalId)) return "experience_sources_invalid";
  }
  if (content.parentVersionId !== undefined && head?.versionId !== content.parentVersionId) return "experience_sources_invalid";

  // Re-focusing or adding references cannot by itself remove a sourced counterexample.
  if (head && isCollaborationExperienceContent(head.content) && practiceIdentity(content) === practiceIdentity(head.content)
    && trialSignals(state, scope, content.owner).get(head.versionId)?.contradicted.size) return "experience_revision_unchanged";
  return undefined;
}
