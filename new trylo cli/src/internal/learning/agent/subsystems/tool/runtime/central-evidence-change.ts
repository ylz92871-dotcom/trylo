import type { BoardState } from "../../../../control/state.js";
import type { LearningJob } from "../../../../control/contracts.js";
import type { CentralLearningSourceContext } from "../../../../control/source-context.js";
import { hasNewToolRuntimeSource } from "../../../../../integration/central-learning/runtime-tool-source-change.js";
import { isManagedToolCheckpointContinuation, isSettledToolPlanningAttempt } from "../domain/evolution/managed-continuation.js";
import { toolLearningFundingIdentity } from "../domain/evolution/funding-identity.js";
import { resultVersionId, type ToolLearningPlan } from "../domain/evolution/pipeline.js";
import type { ManagedToolStage } from "./central-learning.js";
import { toolCentralSourceBinding, toolCentralStageAttempt, toolCentralStageRef } from "./central-stage-key.js";

export type ToolEvidenceComparison = {
  readonly previous: ManagedToolStage;
  readonly context: CentralLearningSourceContext | undefined;
};

/** Compare the same settled question. A repriced grant changes the general
 * input fingerprint but not the semantic digest of the preceding stage. */
export function managedEvidenceArrived(state: BoardState, job: LearningJob, plan: ToolLearningPlan,
  evidence: ToolEvidenceComparison, changedInput: boolean): boolean {
  const prior = evidence.previous, stage = toolCentralStageAttempt(prior.stageRef);
  const { grantId, issueId } = toolLearningFundingIdentity(plan);
  const grant = state.centralLearningGrants?.find(row => row.grantId === grantId);
  if (job.state !== "waiting_evidence" || stage?.jobId !== job.jobId || stage.attempt !== job.attempt
    || prior.issueId !== issueId || prior.grantId !== grantId || grant?.issueId !== issueId
    || prior.offer.owner.plane !== "agent" || prior.offer.owner.domain !== "tool" || prior.offer.policyRef !== prior.policyRef
    || grant.claim !== undefined || grant.reservations.some(row => row.state === "reserved")
    || prior.sourceBindingRef !== toolCentralSourceBinding(job.jobId, prior.stageRef, prior.policyRef)
    || !isSettledToolPlanningAttempt(state, job.jobId, job.attempt)
    || !isManagedToolCheckpointContinuation(state, job.jobId, resultVersionId(job.jobId, job.attempt))) return false;

  // An original planner defer has no construction recipe. Recreate the identity
  // with its original context, so a changed prompt cannot simulate a native change.
  const sameNativeInput = prior.stageRef === toolCentralStageRef(state, plan, job.jobId, job.attempt - 1, prior.sourceContext, null);
  return (changedInput && !sameNativeInput) || hasNewToolRuntimeSource(state, grant.scope, prior.sourceContext, evidence.context);
}
