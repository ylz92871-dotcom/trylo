import type { CentralEconomicEvidenceResult } from "./economic-evidence.js";
import type { CentralLearningEvidenceInput } from "./evidence-decision-contract.js";
import type { CentralResponseForecastQuery } from "../../learning/control/decision/prediction-input.js";

type Assessment = Extract<CentralEconomicEvidenceResult, { status: "ready" }>;

/** Keep all alternatives visible even when the numerical adviser can only
 * pursue a stage objective. Observations are fixed-window totals, not scores. */
export type CentralResponseEvidence = {
  readonly opportunityId: string;
  readonly targetKey: string | null;
  readonly utilityUnit: string | null;
  readonly observed: number;
  readonly observedGross: number | null;
  readonly losses: number;
  readonly pending: number;
  readonly uncertainty: "no_comparison" | "pending_feedback" | "single_window" | "variance_unknown" | "repeated_windows";
  readonly estimate: (Pick<CentralResponseForecastQuery, "mean" | "variance" | "support" | "pendingMeanRange">
    & { readonly forecastRef: string }) | null;
};

export function responseEvidenceFor(candidates: CentralLearningEvidenceInput["candidates"], assessment: Assessment):
  readonly CentralResponseEvidence[] {
  return candidates.map(({ opportunity: { opportunityId } }) => {
    const source = assessment.assessments.find(item => item.input.candidates.some(row => row.opportunityId === opportunityId))?.source;
    const query = source?.forecast.queries.find(row => row.opportunityId === opportunityId);
    const used = new Set(query ? [...query.calibrationUnitIds, ...query.updateUnitIds] : []);
    const deltas = source?.input.history.flatMap(row => used.has(row.unitId) && row.outcome.kind === "paired_window"
      ? [row.outcome.candidateUtility - row.outcome.baselineUtility] : []) ?? [];
    const pending = query?.pending ?? 0;
    const sum = deltas.reduce((total, value) => total + value, 0);

    return { opportunityId, targetKey: source?.input.target.key ?? null, utilityUnit: source?.input.target.utilityUnit ?? null,
      observed: deltas.length, observedGross: deltas.length && Number.isFinite(sum) ? sum : null,
      losses: deltas.filter(value => value < 0).length, pending,
      uncertainty: pending ? "pending_feedback" : !deltas.length ? "no_comparison" : deltas.length === 1 ? "single_window"
        : query?.variance === null ? "variance_unknown" : "repeated_windows",
      estimate: !query || !source ? null : { forecastRef: source.forecast.forecastRef, mean: query.mean,
        variance: query.variance, support: query.support, ...(query.pendingMeanRange ? { pendingMeanRange: query.pendingMeanRange } : {}) } };
  });
}
