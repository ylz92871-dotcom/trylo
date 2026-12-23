import { shortId } from "../../../../domains/shared/hash.js";
import type { LearnedWorkflowNode, WorkflowLearningRequest, WorkflowLearningResult, WorkflowLesson, WorkflowTrace } from "./trace-contracts.js";

export function nodesFromTrace(trace: WorkflowTrace): readonly LearnedWorkflowNode[] {
  const byNode = new Map(trace.steps.filter(step => step.status === "passed").map(step => [step.nodeId, step]));
  return [...byNode.values()].map(step => ({ id: step.nodeId, input: step.input, output: step.output, dependsOn: step.dependsOn, check: step.check }));
}

export function workflowPathKey(nodes: readonly LearnedWorkflowNode[]): string {
  return shortId("path", [JSON.stringify(nodes.map(node => [node.id, [...node.dependsOn].sort(), node.check]))]);
}

/** Alternate successful orders corroborate checkpoint coverage only. Track
 * the writer seen by each read and write so undeclared data hazards still
 * distinguish two schedules. No new order or execution credit is created. */
export function workflowCoverageKey(nodes: readonly LearnedWorkflowNode[]): string {
  const writer = new Map<string, string>();
  const bindings = nodes.map(node => {
    const readFrom = writer.get(node.input), overwrites = writer.get(node.output);
    writer.set(node.output, node.id);
    return JSON.stringify([node.id, node.input, node.output, node.check, [...node.dependsOn].sort(), readFrom, overwrites]);
  });
  return JSON.stringify(bindings.sort());
}

export function traceFitsPath(trace: WorkflowTrace, nodes: readonly LearnedWorkflowNode[]): boolean {
  if (trace.outcome === "success" && workflowPathKey(nodesFromTrace(trace)) !== workflowPathKey(nodes)) return false;
  return trace.steps.every(step => nodes.some(node => node.id === step.nodeId && node.check === step.check
    && JSON.stringify([...node.dependsOn].sort()) === JSON.stringify([...step.dependsOn].sort())));
}

/** A failed checkpoint invalidates its downstream products. Requiring a
 * downstream checkpoint next would leave the executor with no legal action. */
export function canRecoverTo(nodes: readonly Pick<LearnedWorkflowNode, "id" | "dependsOn">[], failed: string, target: string): boolean {
  const invalidated = new Set([failed]);
  for (const node of nodes) {
    const unavailable = node.dependsOn.some(id => invalidated.has(id));
    if (node.id === target) return !unavailable;
    if (unavailable) invalidated.add(node.id);
  }
  return false;
}

/** Only a producer in the recorded target's dependency chain can be rechecked first.
 * The runtime separately requires actual invalidation and fresh receipts. */
export function isRecoveryPrerequisite(contracts: ReadonlyMap<string, { readonly dependsOn: readonly string[] }>,
  target: string, nodeId: string): boolean {
  const pending = new Set([target]);
  for (const id of pending) {
    for (const parent of contracts.get(id)?.dependsOn ?? []) {
      if (parent === nodeId) return true;
      pending.add(parent);
    }
  }
  return false;
}

type RecoveryObservation = { readonly kind: "rechecked" | "failed" | "unknown"; readonly lesson: WorkflowLesson };

function recoveryObservation(trace: WorkflowTrace, index: number, nodes?: readonly LearnedWorkflowNode[]): RecoveryObservation {
  const step = trace.steps[index]!;
  const lesson = { afterNode: step.nodeId, ...(step.recoveryTo === undefined ? {} : { goto: step.recoveryTo }),
    lesson: `Check failed at ${step.nodeId}: ${step.check}. Recheck its inputs before continuing.`,
    evidenceRefs: [trace.traceId, ...step.evidenceRefs] };

  if (step.recoveryTo === undefined || nodes === undefined) return { kind: "unknown", lesson };

  const next = trace.steps[index + 1];
  const recheck = trace.steps.slice(index + 1).find(item => item.nodeId === step.nodeId);
  const evidenceRefs = [...new Set([...lesson.evidenceRefs, ...(next?.evidenceRefs ?? []), ...(recheck?.evidenceRefs ?? [])])];

  if (!canRecoverTo(nodes, step.nodeId, step.recoveryTo) || next?.status === "failed" || recheck?.status === "failed") {
    return { kind: "failed", lesson: { ...lesson, evidenceRefs } };
  }
  if (trace.outcome === "success" && next?.nodeId === step.recoveryTo && recheck?.status === "passed") {
    return { kind: "rechecked", lesson: { ...lesson, evidenceRefs } };
  }
  return { kind: "unknown", lesson };
}

/** The executor takes the first matching edge. A completed recheck outranks
 * an untried edge. A demonstrated dead end only supplies a negative lesson. */
export function lessonsFromTraces(traces: readonly WorkflowTrace[], nodes?: readonly LearnedWorkflowNode[]): readonly WorkflowLesson[] {
  const observations: RecoveryObservation[] = [];
  const failed = new Set<string>();
  const edge = (lesson: WorkflowLesson) => JSON.stringify([lesson.afterNode, lesson.goto]);

  for (const trace of traces) {
    for (const [index, step] of trace.steps.entries()) {
      if (step.status !== "failed") continue;
      const observation = recoveryObservation(trace, index, nodes);
      observations.push(observation);
      if (observation.kind === "failed") failed.add(edge(observation.lesson));
    }
    for (const failure of trace.otherFailures ?? []) {
      observations.push({ kind: "unknown", lesson: { afterNode: `other:${failure.toolCallId}`,
        lesson: "A non-check shell operation failed. Inspect its recorded result and affected inputs before continuing; no successful path follows from this operation.",
        evidenceRefs: [trace.traceId, failure.evidenceRef] } });
    }
  }

  const rank = (observation: RecoveryObservation) => observation.kind === "rechecked" ? 0 : failed.has(edge(observation.lesson)) ? 2 : 1;
  return observations.sort((left, right) => rank(left) - rank(right)).map(observation => {
    if (rank(observation) !== 2) return observation.lesson;
    const { afterNode, lesson, evidenceRefs } = observation.lesson;
    return { afterNode, lesson: `${lesson} Previous recovery failed or is unavailable. Reassess before retrying.`, evidenceRefs };
  });
}

export function correctWorkflowPath(
  request: WorkflowLearningRequest,
  nodes: readonly LearnedWorkflowNode[],
  recovery: readonly WorkflowLesson[],
): WorkflowLearningResult<{ readonly nodes: readonly LearnedWorkflowNode[]; readonly recovery: readonly WorkflowLesson[] }> {
  const correction = request.correction;
  if (correction === undefined) return { ok: true, value: { nodes, recovery } };

  const node = nodes.find(item => item.id === correction.nodeId);
  if (request.parentVersionId === undefined || node === undefined
    || (correction.recoveryTo !== undefined && !nodes.some(item => item.id === correction.recoveryTo))) {
    return { ok: false, code: "invalid_correction", message: "a correction requires a parent and nodes in this task-family path" };
  }

  return { ok: true, value: {
    nodes: nodes.map(item => item.id === node.id ? { ...item, check: correction.check } : item),
    recovery: [{ afterNode: node.id, ...(correction.recoveryTo === undefined ? {} : { goto: correction.recoveryTo }),
      lesson: correction.reason, evidenceRefs: [`correction:${request.requestId}`] }, ...recovery],
  } };
}
