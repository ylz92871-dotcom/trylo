import type { BoardState } from "../../../../control/state.js";
import type { LearningJob } from "../../../../control/contracts.js";
import { readFrozenStage } from "../../../../../integration/central-learning/stage-evidence.js";
import { readCentralPursuitObservations } from "../../../../../integration/learning-allocation/pursuit-observations.js";
import { toolCentralStageAttempt } from "./central-stage-key.js";
import { resultForJob } from "./pipeline-records.js";
import type { ManagedToolStage } from "./central-learning.js";

/** A waiting attempt must have one unambiguous archived assignment. Read
 * outside the worker lock, then validate against the current job at claim. */
export async function readToolEvidenceBaseline(state: BoardState, job: LearningJob, grantId: string,
  location: { readonly boardRoot: string; readonly centralScope: string }): Promise<ManagedToolStage | "unavailable" | undefined> {
  if (job.state !== "waiting_evidence" || resultForJob(state, job.jobId, job.attempt)?.code !== "more_evidence") return undefined;

  const scope = location.centralScope;
  const history = readCentralPursuitObservations(state, scope);
  if (history.status !== "ready") return "unavailable";
  const refs = new Set<string>();
  for (const record of history.observations) {
    if (record.grantId !== grantId) continue;
    const key = toolCentralStageAttempt(record.stageRef);
    if (key?.jobId === job.jobId && key.attempt === job.attempt) refs.add(record.stageRef);
  }

  // Legacy native jobs have no assignment. A recorded but unreadable assignment
  // must not fall back to the old fingerprint that includes the allowance.
  if (!refs.size) return undefined;
  const [stageRef] = refs;
  if (refs.size !== 1 || !stageRef) return "unavailable";
  const frame = await readFrozenStage({ boardRoot: location.boardRoot, scope, grantId, stageRef });
  if (frame.status !== "ready" || frame.value.committedAtSequence > state.sequence) return "unavailable";
  return frame.value.input;
}
