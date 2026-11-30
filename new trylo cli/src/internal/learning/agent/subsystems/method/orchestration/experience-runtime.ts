import { type ExperienceRuntime, type ExperienceRuntimeOptions } from "./experience-runtime-contract.js";
import { ExperienceRuntimeState } from "./experience-runtime-state.js";

export type { ExperienceView, ExperienceStore, ExperienceRuntime, ExperienceRuntimeOptions } from "./experience-runtime-contract.js";

/** Context selection is method-owned. Execution retains only the existing two narrow contacts. */
export function createExperienceRuntime(options: ExperienceRuntimeOptions): ExperienceRuntime {
  const state = new ExperienceRuntimeState(options);
  return {
    legacyArchive: () => state.legacyArchive(),
    legacyEligible: versionId => state.legacyEligible(versionId),
    allowLegacy: turnId => state.allowLegacy(turnId),
    context: (input, trial) => state.enter(input, trial),
    decide: input => state.decide(input),
    catalog: () => state.catalog(),
    observeBeat: report => state.observeBeat(report),
    takeContextConditions: () => state.takeContextConditions(),
    correct: input => state.correct(input),
    expand: versionId => state.expand(versionId),
    slot: (turnId, toolNames, retrievalCue, retrievalSequence, requestBoundarySequence, previousExecutionSpan) =>
      state.slot(turnId, toolNames, retrievalCue, retrievalSequence, requestBoundarySequence, previousExecutionSpan),
    enrich: notice => state.enrich(notice),
    endTurn: signal => state.endTurn(signal),
    claimReview: () => state.claimReview(),
  };
}
