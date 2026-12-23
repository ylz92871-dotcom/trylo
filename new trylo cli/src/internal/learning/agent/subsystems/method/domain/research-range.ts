import { scanForbiddenText } from "../../../../domains/shared/forbidden-scan.js";
import { observationRevisionKey } from "./compilation-evidence.js";
import { canonicalCardJson, type VariantRecord } from "./contracts.js";
import type { ExperienceSource, ReviewFact } from "./experience-state.js";
import type { MethodObservation } from "./inference-observations.js";
import { effectivePredicate, epochOf, scopesOf } from "./scope-state.js";
import { isScopePredicate, matchesScope, scopeEvidenceOf, scopeMatch, type ScopeHypothesis, type ScopeLiteral, type ScopePredicate } from "./scope-learning.js";

type Contrast = {
  readonly status: "narrowed" | "unresolved";
  readonly support: readonly string[];
  readonly counterexamples: readonly string[];
};
type Range = { readonly predicate: ScopePredicate; readonly contrast?: Contrast };
type RangeSource = ExperienceSource & {
  readonly variants?: readonly VariantRecord[];
  readonly feedbackSequences?: ReadonlyMap<string, number>;
};

/** A reversible trial filter, never a registered hypothesis or a new sample.
 * Keep the original evidence partition even when corrections change this view. */
export function deliveryRange(source: RangeSource, scope: ScopeHypothesis, compiled?: ReviewFact): Range {
  const base = effectivePredicate(source, scope);
  const required = new Map(base.all.map(item => [item.feature, item.value]));
  const support: string[] = [], counterexamples: string[] = [];
  let unresolved = false;

  for (const basis of researchBases(source, scope, compiled)) {
    const rows = executedObservations(source, basis.scope, basis.compiled);
    const negatives = rows.filter(item => item.outcome === "unhelpful");
    if (!negatives.length) continue;

    const positives = rows.filter(item => item.outcome === "helped");
    counterexamples.push(...negatives.map(observationRevisionKey));
    const separation = separateExamples(positives, negatives);
    if (!separation) {
      unresolved = true;
      support.push(...positives.map(observationRevisionKey));
      continue;
    }

    support.push(...separation.witnesses.map(observationRevisionKey));
    for (const { feature, value } of separation.literals) {
      if (required.has(feature) && required.get(feature) !== value) unresolved = true;
      else required.set(feature, value);
    }
  }

  if (!counterexamples.length) return { predicate: base };
  const predicate = { all: Array.from(required, ([feature, value]) => ({ feature, value })), exclude: base.exclude };
  if (unresolved || !isScopePredicate(predicate)) {
    return { predicate: base, contrast: { status: "unresolved", support, counterexamples } };
  }
  return { predicate, contrast: { status: "narrowed", support, counterexamples } };
}

/** The compiled procedure must respect each contributing research source.
 * A compiled failure only constrains that exact compilation, never the source. */
function* researchBases(source: ExperienceSource, scope: ScopeHypothesis, compiled?: ReviewFact) {
  const queue: { scope: ScopeHypothesis; compiled?: ReviewFact }[] = [compiled ? { scope, compiled } : { scope }];
  const seen = new Set<string>();
  for (const entry of queue) {
    const key = JSON.stringify([entry.scope.versionId, entry.scope.scopeId]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (source.versions.some(item => item.versionId === entry.scope.versionId && item.researchDerived)) {
      yield { scope: entry.scope, compiled: undefined };
      if (entry.compiled) yield entry;
    }
    for (const binding of entry.compiled?.relatedBindings ?? []) {
      const related = scopesOf(source, binding.versionId).find(item => item.hypothesis.scopeId === binding.scopeId);
      const review = source.facts.find(item => item.kind === "review" && item.factId === binding.compilationId);
      if (related && review?.kind === "review") queue.push({ scope: related.hypothesis, compiled: review });
    }
  }
}

/** Preserve the first declared attempt and the first success independently.
 * A failed attempt can substantiate a reported problem, never a success. */
function boundAttempts(source: RangeSource, scope: ScopeHypothesis, compiled?: ReviewFact) {
  const executed = new Map<string, { attempt: number; success?: number }>();
  const tools = source.variants?.find(item => item.versionId === scope.versionId)?.card.appliesWhen.tools;
  if (!tools?.length) return executed;
  const bindings = new Map(source.fieldings?.filter(item => item.versionId === scope.versionId && item.scope === scope.scopeId)
    .map(item => [item.exposureId, item.binding]));
  for (const fact of source.facts) {
    if (fact.kind !== "execution" || fact.versionId !== scope.versionId) continue;
    const trace = fact.trace;
    if (trace.scopeId !== scope.scopeId || trace.compilationId !== compiled?.factId || trace.firstSequence === undefined) continue;
    const binding = bindings.get(trace.exposureId);
    if (!binding || binding.context.taskId !== trace.taskId || binding.context.opportunityId !== trace.opportunityId ||
      binding.compilationId !== trace.compilationId) continue;
    const success = trace.succeededTools.some(tool => tools.includes(tool));
    if (!success && !trace.failures.some(item => tools.includes(item.tool))) continue;
    const key = canonicalCardJson([trace.taskId, trace.opportunityId, binding.context.features]);
    const prior = executed.get(key) ?? { attempt: fact.sequence };
    if (success && prior.success === undefined) prior.success = fact.sequence;
    executed.set(key, prior);
  }
  return executed;
}

function executedObservations(source: RangeSource, scope: ScopeHypothesis, compiled?: ReviewFact,
  order: "associated" | "before_report" | "local" = "associated") {
  const sinceSequence = Math.max(epochOf(source, scope.versionId, scope.scopeId), compiled?.sequence ?? 0);
  const evidence = scopeEvidenceOf(scope, source.observations, { sinceSequence,
    executionBasis: compiled ? { kind: "compilation", compilationId: compiled.factId } : { kind: "source" } });
  const predicate = effectivePredicate(source, scope);
  const executed = boundAttempts(source, scope, compiled);
  return evidence.observations.filter(item => {
    if (item.scopeId !== scope.scopeId || item.clusterRepresentative !== true || !matchesScope(predicate, item.features)) return false;
    const trace = executed.get(canonicalCardJson([item.taskId, item.opportunityId, item.features]));
    const sequence = order === "local" && item.outcome === "unhelpful" ? trace?.attempt : trace?.success;
    if (sequence === undefined) return false;
    return order === "associated" || order === "before_report" && item.outcome === "unhelpful" ||
      sequence < (source.feedbackSequences?.get(item.observationId) ?? 0);
  });
}

/** A later correction replaces the original report at its actual use, not
 * at correction time. This veto affects only automatic source suggestions.
 * Without a context, a fallback cannot rule out an outstanding exception. */
export function sourceHasException(source: RangeSource, scope: ScopeHypothesis, features?: MethodObservation["features"]): boolean {
  if (!source.feedbackSequences?.size || !source.observations.some(item => item.versionId === scope.versionId &&
    item.scopeId === scope.scopeId && item.outcome === "unhelpful" && item.compilationId === undefined)) return false;
  const exceptions = new Set<string>();
  const requested = features && canonicalCardJson(features);
  for (const item of executedObservations(source, scope, undefined, "local")) {
    const key = canonicalCardJson(item.features);
    if (requested !== undefined && requested !== key) continue;
    if (item.outcome === "unhelpful") exceptions.add(key);
    else if (item.outcome === "helped") exceptions.delete(key);
  }
  return exceptions.size > 0;
}

/** A later deliberate read can contradict an earlier failure without proving
 * a wider rule. Match the entire observation locally, never publish its values
 * in the catalog or infer missing facts. Revisions keep original use order. */
export function renewedRead(source: RangeSource, scope: ScopeHypothesis,
  current?: { readonly taskId: string; readonly features: MethodObservation["features"] }): boolean {
  const failures = new Map<string, number>();
  const recovered = new Set<string>();
  const requested = current && canonicalCardJson(current.features);
  for (const item of executedObservations(source, scope, undefined, "before_report")) {
    const key = canonicalCardJson(item.features);
    if (requested !== undefined && key !== requested) continue;
    if (item.outcome === "unhelpful") {
      failures.set(key, item.sequence);
      recovered.delete(key);
    } else if (item.taskId !== current?.taskId && item.sequence > (failures.get(key) ?? Infinity)) {
      recovered.add(key);
    }
  }
  return recovered.size > 0;
}

/** A missing historical field is neither a contradiction nor confirmation.
 * Once two positive reads disagree, later rows cannot restore unanimity. */
function consistentValues(positive: readonly MethodObservation[]) {
  const values = new Map<string, string | undefined>();
  for (const item of positive) {
    for (const [feature, value] of Object.entries(item.features)) {
      if (!values.has(feature)) values.set(feature, value);
      else if (values.get(feature) !== value) values.set(feature, undefined);
    }
  }
  return values;
}

function separateExamples(positive: readonly MethodObservation[], negative: readonly MethodObservation[]) {
  const values = consistentValues(positive);
  const forced = new Map<string, string>();
  for (const item of negative) {
    // Only a single known difference forces a choice. Keep competing
    // explanations even if a different positive row omitted one of them.
    const differences = Object.entries(item.features).flatMap(([feature, actual]) => {
      const value = values.get(feature);
      return value !== undefined && value !== actual ? [{ feature, value }] : [];
    });
    if (differences.length === 0) return undefined;
    if (differences.length === 1) forced.set(differences[0]!.feature, differences[0]!.value);
  }

  const literals = Array.from(forced, ([feature, value]) => ({ feature, value }));
  const predicate = { all: literals, exclude: [] };
  if (!isScopePredicate(predicate) || !literals.every(disclosable)) return undefined;
  if (negative.some(item => scopeMatch(predicate, item.features) !== "mismatch")) return undefined;

  // Never assemble a conjunction that no actual successful trial exhibited.
  const witnesses = positive.filter(item => matchesScope(predicate, item.features));
  return witnesses.length ? { literals, witnesses } : undefined;
}

// Only categorical labels may move from an individual task into the index.
function disclosable({ feature, value }: ScopeLiteral): boolean {
  const label = /^[\p{L}_][\p{L}\p{N}_-]*$/u;
  return [feature, value].every(text => label.test(text) && !/secret|token|password|api[_-]?key|^sk-/i.test(text))
    && !scanForbiddenText([feature, value]).length;
}
