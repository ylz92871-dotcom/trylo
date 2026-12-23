import type { BoardState } from "../../../../control/state.js";
import { contentHashOf } from "../../../../control/hash.js";
import type { CentralLearningSourceContext } from "../../../../control/source-context.js";
import { toolLearningFundingIdentity } from "../domain/evolution/funding-identity.js";
import type { ToolLearningPlan } from "../domain/evolution/pipeline.js";
import { isToolPipelineCounter } from "../domain/evolution/pipeline-lifetime.js";
import { toolLearningInputFingerprint } from "./pipeline-planning.js";

/** Repricing this same task must not be mistaken for a new source. */
export function toolCentralSemanticFingerprint(state: BoardState, plan: ToolLearningPlan): string {
  const identity = toolLearningFundingIdentity(plan);
  const semanticState = { ...state, centralLearningGrants: (state.centralLearningGrants ?? []).filter(grant => grant.issueId !== identity.issueId) };
  return toolLearningInputFingerprint(semanticState, plan);
}

/** Preserve the exact pre-dispatch digest when checking an earlier attempt. */
export function toolCentralStageRef(state: BoardState, plan: ToolLearningPlan, jobId: string, attempt: number,
  centralSourceContext: CentralLearningSourceContext | undefined, recipeVersionId: string | null) {
  const fingerprint = toolCentralSemanticFingerprint(state, plan);
  return `tool-stage:${jobId}:${attempt + 1}:${contentHashOf({ plan, attempt, fingerprint,
    ...(centralSourceContext === undefined ? {} : { centralSourceContext }), recipeVersionId })}`;
}

export function toolCentralStageAttempt(stageRef: string) {
  const match = /^tool-stage:(tool-learning_v1_[a-f0-9]{64}):([1-9][0-9]{0,9}):[a-f0-9]{64}$/.exec(stageRef);
  if (match === null || !isToolPipelineCounter(Number(match[2]))) return undefined;

  return { jobId: match[1]!, attempt: Number(match[2]) };
}

export function toolCentralSourceBinding(jobId: string, stageRef: string, policyRef: string): string {
  return `tool-source:${contentHashOf({ jobId, stageRef, policyRef })}`;
}
