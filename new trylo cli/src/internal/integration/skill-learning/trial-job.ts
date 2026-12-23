import { shortId } from "../../learning/domains/shared/hash.js";
import { contentHashOf } from "../../learning/control/hash.js";
import { findActivationByProposal, findProposal, type BoardState } from "../../learning/control/state.js";
import type { BoardStore } from "../../learning/control/store-port.js";
import { applySkillCommand, loadSkillBoard, skillCandidateScope } from "./board.js";
import type { SkillCandidate, SkillOpportunity } from "./runtime-contract.js";

export function skillTrialJobId(versionId: string, opportunity: SkillOpportunity): string {
  return shortId("skill-trial", [versionId, opportunity.opportunityId, opportunity.trialRevision ?? ""]);
}

/** A new dispatch alone is not new evidence for the first demonstration. */
export function skillTrialCheckpoint(state: BoardState, candidate: SkillCandidate, opportunity: SkillOpportunity) {
  const jobId = skillTrialJobId(candidate.versionId, candidate.firstComparisonRef === undefined ? opportunity
    : { ...opportunity, opportunityId: candidate.content.sourceOpportunityId });
  const job = state.jobs.find(item => item.jobId === jobId);
  const waiting = job?.state === "waiting_evidence" || job?.state === "succeeded" || job?.state === "failed";
  return { jobId, job, waiting };
}

/** Trial and active versions share one Board pointer. An independent pass
 * must neither replace an approved version nor revive a superseded draft. */
export function skillTrialBlocker(state: BoardState, candidate: SkillCandidate): string | undefined {
  const proposal = findProposal(state, candidate.draft.id);
  if (proposal?.lifecycle !== "evaluating") return "trial_version_superseded";

  const latest = state.assets.filter(asset => asset.kind === "skill" && asset.scope === proposal.scope).at(-1);
  if (latest?.versionId !== candidate.versionId || latest.createdFromProposalId !== proposal.proposalId
    || latest.parentVersionId !== candidate.baselineVersionId || latest.contentHash !== contentHashOf(candidate.content)
    || state.tombstones.some(item => item.entityId === candidate.versionId || item.entityId === proposal.proposalId)) {
    return "trial_version_superseded";
  }

  return findActivationByProposal(state, proposal)?.pointer === "active" ? "trial_active_version_retained" : undefined;
}

/** Existing Board jobs own trial checkpoints; no parallel asset or retry ledger. */
export async function startSkillTrialJob(board: BoardStore, candidate: SkillCandidate, opportunity: SkillOpportunity, issuedAt: string): Promise<
  { readonly kind: "ready"; readonly jobId: string } | { readonly kind: "waiting"; readonly reason: string }> {
  const state = await loadSkillBoard(board);
  const blocker = skillTrialBlocker(state, candidate);
  if (blocker !== undefined) return { kind: "waiting", reason: blocker };

  const { jobId, job, waiting } = skillTrialCheckpoint(state, candidate, opportunity);
  if (waiting) {
    return { kind: "waiting", reason: "trial_waiting_new_opportunity" };
  }

  if (job === undefined) await applySkillCommand(board, { type: "enqueue_job", issuedAt, commandId: `${jobId}:enqueue`, job: {
    jobId, observationId: opportunity.opportunityId, domain: "skill", scope: skillCandidateScope(candidate),
    maxAttempts: 1, dedupeKey: jobId,
  } });

  if (job?.state !== "running") await applySkillCommand(board, { type: "start_job", issuedAt, commandId: `${jobId}:start`, jobId });

  return { kind: "ready", jobId };
}

export async function completeSkillTrialJob(board: BoardStore, jobId: string, outcome: "waiting_evidence" | "succeeded", issuedAt: string): Promise<void> {
  await applySkillCommand(board, { type: "complete_job", issuedAt, commandId: `${jobId}:${outcome}`, jobId, next: outcome });
}
