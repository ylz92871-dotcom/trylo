import type { LearnedWorkflowNode, WorkflowBranch, WorkflowCorrection, WorkflowLearningRequest, WorkflowTrace } from "./trace-contracts.js";
import { workflowConditionKey } from "./family.js";
import { canRecoverTo, nodesFromTrace, traceFitsPath, workflowCoverageKey, workflowPathKey } from "./trace-paths.js";

export type TraceDerivation = "current" | "ordered_only" | "legacy_cost" | "legacy_correction";

export function usesOrderedFailures(mode: TraceDerivation) {
  return mode === "current" || mode === "ordered_only";
}

export type Candidate = {
  readonly key: string;
  readonly nodes: readonly LearnedWorkflowNode[];
  readonly traces: readonly WorkflowTrace[];
};

export type ConditionGroup = {
  readonly when: Readonly<Record<string, string>>;
  readonly traces: readonly WorkflowTrace[];
  readonly candidates: readonly Candidate[];
  readonly correction?: WorkflowCorrection;
};

/** A failed prefix is evidence about the attempted order. Repeated visits
 * during recovery do not introduce new positions in the proposed recipe. */
export function matchingTraces(traces: readonly WorkflowTrace[], nodes: readonly LearnedWorkflowNode[], mode: TraceDerivation) {
  return traces.filter(trace => {
    if (!traceFitsPath(trace, nodes)) return false;
    if (!usesOrderedFailures(mode) || trace.outcome === "success") return true;

    const observed = [...new Set(trace.steps.map(step => step.nodeId))];
    return observed.length > 0 && observed.every((id, index) => nodes[index]?.id === id);
  });
}

/** Alias trace ids do not corroborate a decision. The caller has already
 * collapsed cumulative snapshots of the same runtime execution. */
export function corroboratingTrace(first: WorkflowTrace, traces: readonly WorkflowTrace[]) {
  const receipts = new Set(first.steps.flatMap(step => step.evidenceRefs));
  return traces.find(trace => trace.outcome === "success" && trace.traceId !== first.traceId
    && trace.steps.every(step => step.evidenceRefs.every(ref => !receipts.has(ref))));
}

export function applicableCorrection(request: WorkflowLearningRequest, when: Readonly<Record<string, string>>) {
  const required = request.correction?.when ?? request.conditions ?? {};
  return Object.entries(required).every(([key, value]) => when[key] === value) ? request.correction : undefined;
}

/** Comparing schedules requires every original write. A collapsed retry
 * hides writes, and the main input alone misses overwritten join operands. */
export function alternateOrderKey(trace: WorkflowTrace, nodes: readonly LearnedWorkflowNode[]) {
  if (trace.steps.length !== nodes.length) return undefined;
  const outputs = new Map(nodes.map(node => [node.id, node.output]));
  const writer = new Map<string, string>();

  for (const node of nodes) {
    if (node.dependsOn.some(id => writer.get(outputs.get(id)!) !== id)) return undefined;
    writer.set(node.output, node.id);
  }

  return workflowCoverageKey(nodes);
}

export function supportsOrder(candidate: Candidate, correction?: WorkflowCorrection) {
  return !candidate.traces.some(trace => trace.outcome === "failure")
    && (correction === undefined || candidate.nodes.some(node => node.id === correction.nodeId && node.check === correction.check));
}

function repeatedlySupported(candidate: Candidate, coverage: ReadonlyMap<string, readonly WorkflowTrace[]>, correction?: WorkflowCorrection): boolean {
  if (!supportsOrder(candidate, correction)) return false;

  // A repeated order binds actual files at execution time. Only *different*
  // orders need the stricter read/write proof for these concrete artifacts.
  const successes = candidate.traces.filter(trace => trace.outcome === "success");
  const first = successes[0];
  if (first === undefined) return false;
  if (corroboratingTrace(first, successes) !== undefined) return true;
  if (coverage.size === 0) return false;

  const current = successes.at(-1)!;
  const key = alternateOrderKey(current, candidate.nodes);
  return key !== undefined && corroboratingTrace(current, coverage.get(key) ?? []) !== undefined;
}

type OrderedFailure = { readonly next: Map<string, OrderedFailure>; traceId?: string };

/** Windowing runs before candidate enumeration. Index failed ordered
 * prefixes once, without comparing every success against every failure. */
export function indexOrderFailures(latest: readonly WorkflowTrace[]) {
  const root: OrderedFailure = { next: new Map() };
  const edge = (id: string, node: Pick<LearnedWorkflowNode, "dependsOn" | "check">) =>
    JSON.stringify([id, [...node.dependsOn].sort(), node.check]);

  for (const trace of latest) {
    if (trace.outcome !== "failure" || trace.steps.length === 0) continue;
    let prefix = root;
    // Each node has one frozen contract. A recovery revisit adds no position.
    for (const [id, step] of new Map(trace.steps.map(step => [step.nodeId, step]))) {
      const key = edge(id, step);
      const next = prefix.next.get(key) ?? { next: new Map<string, OrderedFailure>() };
      prefix.next.set(key, next);
      prefix = next;
    }
    prefix.traceId ??= trace.traceId;
  }

  return (nodes: readonly LearnedWorkflowNode[]) => {
    let prefix: OrderedFailure | undefined = root;
    for (const node of nodes) {
      prefix = prefix.next.get(edge(node.id, node));
      if (prefix === undefined || prefix.traceId !== undefined) return prefix?.traceId;
    }
    return undefined;
  };
}

function eligibleCandidates(candidates: readonly Candidate[], mode: TraceDerivation, correction?: WorkflowCorrection) {
  const compatible = correction === undefined ? candidates : candidates.filter(({ nodes }) =>
    nodes.some(node => node.id === correction.nodeId)
    && (correction.recoveryTo === undefined || canRecoverTo(nodes, correction.nodeId, correction.recoveryTo)));

  // Keep the underlying evidence even if a shorter alternative omits the
  // corrected check. Unavailable corrections are diagnosed by the learner.
  const applicable = compatible.length > 0 ? compatible : candidates;
  const coverage = new Map<string, WorkflowTrace[]>();
  if (mode === "current") {
    for (const candidate of applicable) {
      if (correction !== undefined && !supportsOrder(candidate, correction)) continue;
      for (const trace of candidate.traces) {
        if (trace.outcome !== "success") continue;
        const key = alternateOrderKey(trace, nodesFromTrace(trace));
        if (key === undefined) continue;
        const peers = coverage.get(key) ?? [];
        peers.push(trace);
        coverage.set(key, peers);
      }
    }
  }
  const established = applicable.filter(candidate => repeatedlySupported(candidate, coverage, correction));
  return established.length > 0 ? established : applicable;
}

export function conditionGroups(request: WorkflowLearningRequest, traces: readonly WorkflowTrace[], mode: TraceDerivation): readonly ConditionGroup[] {
  const groups = new Map<string, WorkflowTrace[]>();

  for (const trace of traces) {
    const key = workflowConditionKey(trace.conditions);
    groups.set(key, [...(groups.get(key) ?? []), trace]);
  }

  return [...groups.values()].map(group => {
    const paths = new Map<string, readonly LearnedWorkflowNode[]>();
    for (const trace of group.filter(item => item.outcome === "success")) {
      const nodes = nodesFromTrace(trace);
      paths.set(workflowPathKey(nodes), nodes);
    }

    const when = group[0]?.conditions ?? {};
    const correction = applicableCorrection(request, when);
    const candidates = [...paths].map(([key, nodes]) => ({ key, nodes, traces: matchingTraces(group, nodes, mode) }));

    return { when, traces: group, ...(correction === undefined ? {} : { correction }),
      candidates: usesOrderedFailures(mode) ? eligibleCandidates(candidates, mode, correction) : candidates };
  });
}

/** Break ties using only complete observations of the selected recipe.
 * Failures of an earlier check cannot decide a corrected branch. */
export function repeatedFailuresPerSuccess(group: ConditionGroup, branch: WorkflowBranch) {
  const credited = new Set(branch.positiveEvidenceRefs);
  let repeats = 0;
  for (const trace of group.traces) {
    if (!credited.has(trace.traceId)) continue;
    const commands = (trace.otherFailures ?? []).map(item => item.command);
    repeats += commands.length - new Set(commands).size;
  }
  return repeats / Math.max(1, credited.size);
}
