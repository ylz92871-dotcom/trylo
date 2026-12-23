import type { VariantRecord } from "../domain/contracts.js";
import type { MethodExperienceFact } from "../domain/experience-facts.js";
import type { ExperienceSource } from "../domain/experience-state.js";
import type { ExperienceModelPort, ExperienceRuntimePort } from "../experience-port.js";
import type { MethodBeatReport, MethodFeedbackNotice, MethodRequest, MethodSlotDelivery } from "../port.js";
import type { MethodExecutionSpan } from "../domain/execution-trace.js";
import type { MethodApplicationReport } from "../domain/application-report.js";

export type ExperienceView = ExperienceSource & {
  readonly variants: readonly VariantRecord[];
  /** First report order only. A later correction cannot backdate a read. */
  readonly feedbackSequences?: ReadonlyMap<string, number>;
};

/** The locked decision was invalidated before any Board command was built. */
export class StaleMethodDecision extends Error {
  constructor() {
    super("method_decision_unbound");
  }
}

export type ExperienceStore = {
  load(): Promise<ExperienceView>;
  append(make: (current: ExperienceView) => MethodExperienceFact): Promise<ExperienceView>;
};

export type ExperienceRuntime = ExperienceRuntimePort & {
  observeBeat?(report: MethodBeatReport): Promise<void>;
  legacyArchive(): readonly VariantRecord[];
  legacyEligible?(versionId: string): boolean;
  allowLegacy(turnId: string): boolean;
  slot(turnId: string, toolNames?: readonly string[], retrievalCue?: string, retrievalSequence?: number,
    requestBoundarySequence?: number, previousExecutionSpan?: MethodExecutionSpan, availableChars?: number): Promise<MethodSlotDelivery | undefined>;
  feedbackSlot?(request: MethodRequest): Promise<MethodSlotDelivery | undefined>;
  enrich(notice: MethodFeedbackNotice): Promise<MethodFeedbackNotice>;
  endTurn(signal?: AbortSignal): Promise<void>;
  /** One normal or PA-selected review opportunity per host task. */
  claimReview?(): boolean;
};

export type ExperienceRuntimeOptions = {
  readonly centralSourceContext?: import("../experience-port.js").ExperienceReviewRequest["centralSourceContext"];
  readonly correct: (observationId: string, outcome: import("../domain/inference.js").MethodObservation["outcome"], reason: string,
    application?: MethodApplicationReport) => Promise<void>;
  readonly store: ExperienceStore;
  readonly model?: ExperienceModelPort;
  readonly revise: (versionId: string, hint: string) => Promise<void>;
  readonly emit: (kind: string, payload: Readonly<Record<string, string | number | boolean>>) => void;
};
