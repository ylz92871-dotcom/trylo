import type { BoardState } from "../../../../control/state.js";
import { contentHashOf } from "../../../../control/hash.js";
import { isHostToolDelivery, knownToolOutputHash } from "../domain/evolution/task-delivery.js";
import type { ToolTaskFeedback } from "../domain/evolution/task-feedback.js";
import { productionFromBoard } from "./production-assets.js";
import { taskFeedbackFromBoard } from "./tool-task-feedback.js";
import { correction } from "../domain/evolution/assessment-evidence.js";

/** A projection for one immutable Board read. Recovery may see many rewordings
 * of a single report. Validate the receipts once per version, before charging
 * any of those rewordings against the recovery window. */
export function checkedToolDeliveries(state: BoardState) {
  const byVersion = new Map<string, ReadonlyMap<string, ToolTaskFeedback>>();

  return (guess: ToolTaskFeedback): boolean => {
    if (guess.source !== "model" || guess.attribution !== "implementation"
      || guess.observedMetrics || guess.baselineMetrics || !guess.evidenceRefs.every(ref => guess.useIds.includes(ref))) return false;

    let verified = byVersion.get(guess.versionId);
    if (!verified) {
      verified = acceptedCalls(state, guess.versionId);
      byVersion.set(guess.versionId, verified);
    }

    const receipt = verified.get(guess.useIds[0]!);
    return receipt?.sessionId === guess.sessionId && guess.useIds.every(id => receipt.useIds.includes(id));
  };
}

/** Only an independent delivery and its complete, matching execution set can
 * settle a value guess. Neither the narrative nor the approval is a verdict. */
function acceptedCalls(state: BoardState, versionId: string) {
  const accepted = new Map<string, ToolTaskFeedback>();
  const history = taskFeedbackFromBoard(state, versionId);
  if (!history.ok) return accepted; // Normal inquiry validation reports the archive failure.

  const receipts = history.records.filter(row => isHostToolDelivery(row) && row.outcome === "solved" && row.recommendation === "retain");
  if (!receipts.length) return accepted;

  const uses = new Map((state.toolUses ?? []).filter(row => row.versionId === versionId).map(row => [row.useId, row]));
  const workspaceId = uses.values().next().value?.workspaceId;
  if (!workspaceId) return accepted;

  const production = productionFromBoard(state, versionId, workspaceId);
  if (!production.ok || production.plan.type !== "tool_production_package") return accepted;

  const checks = `frozen-checks:${contentHashOf(production.plan.checks)}`;
  const digest = contentHashOf(production.plan);
  const disputed = new Set<string>();
  for (const item of history.records) {
    if (item.source !== "user" || item.attribution !== "implementation") continue;
    for (const useId of item.useIds) {
      if (correction(item)) disputed.add(useId);
      else if (item.outcome === "solved" && item.recommendation === "retain") disputed.delete(useId);
    }
  }
  for (const receipt of receipts) {
    if (!receipt.evidenceRefs.includes(checks) || receipt.useIds.some(id => disputed.has(id))) continue;
    const calls = receipt.useIds.map(id => uses.get(id)).filter(use => use !== undefined);
    const expected = knownToolOutputHash(production.plan, calls);
    if (expected === undefined || calls.length !== receipt.useIds.length || !calls.every(use => use.workspaceId === workspaceId
      && use.contentHash === digest && use.execution === "returned" && use.outputHash === expected)) continue;

    for (const id of receipt.useIds) accepted.set(id, receipt);
  }
  return accepted;
}
