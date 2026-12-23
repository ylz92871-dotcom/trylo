import type { LearnedWorkflowNode, WorkflowStep } from "../domain/trace-contracts.js";

type ReadDigest = (path: string) => string | undefined;

/** A transient read projection. It may withhold a stale checkpoint, but only
 * the existing invalidation journal may change replayed execution state. */
export function currentWorkflowOutputs(outputs: ReadonlyMap<string, WorkflowStep>, read?: ReadDigest) {
  const observations = new Map<string, string | undefined>();

  function changed(step: WorkflowStep) {
    return read !== undefined && step.status === "passed"
      && (step.outputDigest === undefined || read(step.output) !== step.outputDigest);
  }

  function staleInput(ids: readonly string[]): string | undefined {
    for (const id of ids) {
      const stale = staleSource(id);
      if (stale !== undefined) return stale;
    }
    return undefined;
  }

  function staleSource(id: string): string | undefined {
    if (read === undefined) return undefined;
    if (observations.has(id)) return observations.get(id);
    const step = outputs.get(id);
    if (step === undefined) return undefined;

    // A committed step refers only to earlier passes. Rechecking an ancestor
    // invalidates descendants, so the retained projection stays acyclic.
    const stale = staleInput(step.dependsOn) ?? (changed(step) ? id : undefined);
    observations.set(id, stale);
    return stale;
  }

  return { staleSource, staleInput, changed };
}

/** Capture only a unique frozen check's declared or previously bound file.
 * Actual paths can differ on the first binding. Never infer paths from shell
 * arguments, or open unrelated example files for an ambiguous command. */
export function observeWorkflowCheck(command: string, nodes: readonly LearnedWorkflowNode[],
  outputs: ReadonlyMap<string, WorkflowStep>, read?: ReadDigest) {
  if (read === undefined) return undefined;
  const matches = nodes.filter(node => node.check === command);
  const node = matches[0];
  if (matches.length !== 1 || node === undefined || node.dependsOn.some(id => outputs.get(id)?.status !== "passed")) return undefined;

  const output = outputs.get(node.id)?.output ?? node.output;
  const stale = currentWorkflowOutputs(outputs, read).staleInput(node.dependsOn);
  return { output, digest: read(output), stale };
}
