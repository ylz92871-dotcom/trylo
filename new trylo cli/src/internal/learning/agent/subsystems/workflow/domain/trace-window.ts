import type { WorkflowLearningRequest, WorkflowLearningResult, WorkflowTrace } from "./trace-contracts.js";
import { workflowConditionKey } from "./family.js";
import { effectiveWorkflowTraces, traceHasFailure } from "./trace-statistics.js";
import { isDeepStrictEqual } from "node:util";
import { alternateOrderKey, applicableCorrection, corroboratingTrace, indexOrderFailures, supportsOrder } from "./trace-candidates.js";
import { nodesFromTrace, workflowPathKey } from "./trace-paths.js";

export function workflowBudgetUsage(request: WorkflowLearningRequest) {
  return { episodes: request.traces.length, steps: request.traces.reduce((sum, trace) => sum + trace.steps.length, 0),
    estimatedTokens: Math.ceil(JSON.stringify(request).length / 4) };
}

export function workflowBudgetFits(request: WorkflowLearningRequest): boolean {
  const usage = workflowBudgetUsage(request);
  return usage.episodes <= request.budget.maxEpisodes && usage.steps <= request.budget.maxSteps && usage.estimatedTokens <= request.budget.maxTokens;
}

/** Prefer a direct witness of the parent's order. A different schedule
 * may corroborate that witness but cannot stand in for it on its own. */
function retainedSuccesses(latest: readonly WorkflowTrace[], supported: ReadonlySet<string>, request: WorkflowLearningRequest,
  counterexamples: Map<string, string>) {
  const correction = applicableCorrection(request, latest[0]?.conditions ?? {});
  const failureFor = correction === undefined ? undefined : indexOrderFailures(latest);
  const successes = latest.filter(trace => trace.outcome === "success").map(trace => {
    const nodes = nodesFromTrace(trace);
    const key = workflowPathKey(nodes);
    const current = supportsOrder({ key, nodes, traces: [] }, correction);
    const failure = current ? failureFor?.(nodes) : undefined;
    if (failure !== undefined) counterexamples.set(trace.traceId, failure);
    return { trace, nodes, key, admissible: current && failure === undefined };
  });
  if (successes.length === 0) return [];

  const paths = new Set(successes.filter(item => supported.has(item.trace.traceId)).map(item => item.key));
  const parent = successes.find(item => paths.has(item.key));
  if (parent === undefined) return [successes[0]!.trace];

  if (!parent.admissible) return [parent.trace];

  const coverage = alternateOrderKey(parent.trace, parent.nodes);
  const peers = successes.filter(item => item.key === parent.key
    || coverage !== undefined && item.admissible && alternateOrderKey(item.trace, item.nodes) === coverage);
  if (peers.length === successes.length) return [parent.trace];

  // Only a competing topology makes one vs repeated support decisive.
  const witness = corroboratingTrace(parent.trace, peers.map(item => item.trace));
  return witness === undefined ? [parent.trace] : [parent.trace, witness];
}

/** Select this round's evidence, preserving new nominations and every known
 * condition's successful support plus most recent failure. Older facts remain
 * immutable in the parent Board lineage; omissions are explicit references.
 */
export function windowWorkflowHistory(input: {
  readonly request: WorkflowLearningRequest;
  readonly history: readonly WorkflowTrace[];
  readonly parentVersionId: string;
  readonly supportedTraceIds?: readonly string[];
}): WorkflowLearningResult<WorkflowLearningRequest> {
  const { request, parentVersionId } = input;

  if (new Set(request.traces.map(trace => trace.traceId)).size !== request.traces.length) {
    return { ok: false, code: "invalid_evidence", message: "explicit traces must have unique identities" };
  }

  const source = [...new Map([...input.history, ...request.traces].map(trace => [trace.traceId, trace])).values()];
  const byId = new Map(source.map(trace => [trace.traceId, trace]));

  for (const trace of [...input.history, ...request.traces]) {
    if (!isDeepStrictEqual(byId.get(trace.traceId), trace)) return { ok: false, code: "evidence_conflict", message: trace.traceId };
  }

  const mandatory = new Set(request.traces.map(trace => trace.traceId));
  const supported = new Set(input.supportedTraceIds ?? []);
  const groups = new Map<string, WorkflowTrace[]>();

  for (const trace of effectiveWorkflowTraces(source)) {
    const key = workflowConditionKey(trace.conditions);
    groups.set(key, [...(groups.get(key) ?? []), trace]);
  }

  const counterexamples = new Map<string, string>();
  for (const traces of groups.values()) {
    const latest = [...traces].reverse();
    for (const success of retainedSuccesses(latest, supported, request, counterexamples)) mandatory.add(success.traceId);
    const failure = latest.find(traceHasFailure);
    if (failure !== undefined) mandatory.add(failure.traceId);
  }

  // Keep corrected successes and the failure that defeats their support
  // together, even when a newer unrelated failure occupies the usual slot.
  const selected = new Set(mandatory);
  for (const id of mandatory) {
    const failure = counterexamples.get(id);
    if (failure !== undefined) selected.add(failure);
  }

  function build(): WorkflowLearningRequest {
    const retained = source.filter(trace => selected.has(trace.traceId));
    return { ...request, parentVersionId, traces: retained, evidenceWindow: {
      parentVersionId, statisticsScope: "window", retainedTraceIds: retained.map(trace => trace.traceId),
      omittedRefs: source.filter(trace => !selected.has(trace.traceId)).map(trace => JSON.stringify([parentVersionId, trace.traceId])),
    } };
  }

  if (!workflowBudgetFits(build())) {
    const needed = workflowBudgetUsage(build());
    return { ok: false, code: "waiting_evidence_budget", message: `preserving explicit traces and every condition needs at least ${needed.episodes} episodes, ${needed.steps} steps and ${needed.estimatedTokens} estimated tokens; no branch was discarded` };
  }

  let optionalAttempts = 0;

  for (const trace of [...source].reverse()) {
    if (selected.has(trace.traceId)) continue;
    if (selected.size >= request.budget.maxEpisodes || optionalAttempts >= request.budget.maxEpisodes) break;
    optionalAttempts += 1;
    const failure = counterexamples.get(trace.traceId);
    if (failure !== undefined) selected.add(failure);
    selected.add(trace.traceId);
    if (!workflowBudgetFits(build())) selected.delete(trace.traceId);
    if (failure !== undefined && !workflowBudgetFits(build())) selected.delete(failure);
  }

  return { ok: true, value: build() };
}
