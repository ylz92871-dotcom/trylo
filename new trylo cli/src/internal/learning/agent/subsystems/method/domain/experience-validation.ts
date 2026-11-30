import { type MethodObservation } from "./inference-observations.js";
import { METHOD_INFERENCE_POLICY } from "./inference.js";
import { scopeEvidenceOf, scopePredicateKey, type ScopeHypothesis, type ScopePredicate } from "./scope-learning.js";
import { type MethodExperienceFact } from "./experience-facts.js";
import { canonicalCardJson } from "./contracts.js";
import { scanForbiddenText } from "../../../../domains/shared/forbidden-scan.js";
import type { ExperienceExposureBinding } from "./exposure-binding.js";
import { procedureEvidenceError, procedureTextFields } from "./procedure.js";
import { compilationRepairRequired, compilationRevisionError } from "./recompile-policy.js";
import { isCompilationReview } from "./compilation-review.js";
import { compilationDeliveryError } from "./experience-render.js";
import { reentryQualificationOf } from "./review-progress.js";
import { executionAdoptionFor } from "./execution-trace.js";
import { epochOf } from "./scope-state.js";

export type ExperienceSource = {
  readonly fieldings?: readonly { readonly exposureId?: string; readonly versionId: string; readonly turnId: string;
    readonly scope: string; readonly beat?: number; readonly useSequence?: number; readonly binding?: ExperienceExposureBinding }[];
  readonly sequence: number;
  readonly facts: readonly MethodExperienceFact[];
  readonly observations: readonly MethodObservation[];
  readonly versions: readonly { readonly versionId: string; readonly hint: string; readonly researchDerived?: true }[];
};

export type ScopeFact = Extract<MethodExperienceFact, { kind: "scope" }>;

export type ReviewFact = Extract<MethodExperienceFact, { kind: "review" }>;

export type MaturityPolicy = "current" | "legacy_compact";

export type MaturityProjection = (scope: ScopeHypothesis) => ReviewFact | undefined;

export type MaturityContext = {
  readonly policy: MaturityPolicy; readonly visiting: Set<string>;
  readonly memo: Map<string, ReviewFact | undefined>; readonly revisions: ReadonlySet<string>;
};

export function compilationSemanticError(source: ExperienceSource, fact: ReviewFact, scope: ScopeHypothesis): string | undefined {
  const review = fact.review;
  if ((review.decision === "promote" || review.decision === "expression") && review.compact === undefined) return "invalid_compilation";

  if (review.decision === "narrow" && ((review.compact === undefined) !== (review.procedure === undefined))) return "invalid_narrow_compilation";

  if (isCompilationReview(review) &&
    scanForbiddenText([review.compact.when, review.compact.action, review.compact.exceptions]).length > 0) return "invalid_compilation";

  if (isCompilationReview(review)) {
    const deliveryError = compilationDeliveryError({ compact: review.compact,
      ...(review.procedure === undefined ? {} : { procedure: review.procedure }) });
    if (deliveryError !== undefined) return deliveryError;
  }

  if (review.procedure !== undefined) {
    const available = scopeEvidenceOf(scope, source.observations,
      { sinceSequence: epochOf(source, fact.versionId, fact.scopeId) }).observations;
    const procedureError = procedureEvidenceError(review.procedure, available);
    if (procedureError !== undefined || scanForbiddenText(procedureTextFields(review.procedure)).length > 0) return procedureError ?? "invalid_procedure_text";
  }

  const currentCompilation = [...source.facts].reverse().find((item): item is ReviewFact => item.kind === "review" &&
    item.versionId === fact.versionId && item.scopeId === fact.scopeId && isCompilationReview(item.review));
  if (currentCompilation?.review.compact !== undefined && review.procedure !== undefined) {
    const repair = compilationRepairRequired(source, scope, currentCompilation);
    const reentry = reentryQualificationOf(source, scope, currentCompilation);
    const mode = reentry !== undefined && reentry.confidence >= METHOD_INFERENCE_POLICY.algorithmThreshold ? "requalified" : repair ? "repair" : "ordinary";
    const revisionError = compilationRevisionError({ compact: currentCompilation.review.compact,
      ...(currentCompilation.review.procedure === undefined ? {} : { procedure: currentCompilation.review.procedure }) }, review, mode);
    if (revisionError !== undefined) return revisionError;
  }

  return undefined;
}

export function executionFactError(source: ExperienceSource, fact: Extract<MethodExperienceFact, { kind: "execution" }>): string | undefined {
  const trace = fact.trace;
  const fielding = source.fieldings?.find(item => item.exposureId === trace.exposureId && item.versionId === fact.versionId &&
    item.turnId === trace.taskId && item.scope === trace.scopeId && item.beat === trace.beat &&
    item.binding?.context.opportunityId === trace.opportunityId && item.binding?.compilationId === trace.compilationId &&
    item.useSequence !== undefined && item.useSequence < fact.sequence);
  if (fielding?.binding === undefined) return "execution_without_bound_delivery";

  const boundary = fielding.binding.requestBoundarySequence;
  if (boundary !== undefined && (trace.firstSequence === undefined || trace.lastSequence === undefined ||
    trace.firstSequence <= boundary) || boundary === undefined && trace.firstSequence !== undefined) return "execution_without_fresh_request_span";

  return executionAdoptionFor(source.facts, fielding, fact.sequence) === undefined ? "execution_without_prior_adoption" : undefined;
}

export function restricts(before: ScopePredicate, after: ScopePredicate): boolean {
  const allKey = (all: ScopePredicate["all"]) => scopePredicateKey({ all, exclude: [] });
  const beforeExclude = before.exclude.map(item => canonicalCardJson(item));
  const afterExclude = new Set(after.exclude.map(item => canonicalCardJson(item)));
  return allKey(before.all) === allKey(after.all) && beforeExclude.every(item => afterExclude.has(item)) &&
    after.exclude.length > before.exclude.length;
}
