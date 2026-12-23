import { sha256Hex } from "../../../src/internal/learning/control/hash.js";
import { tasks } from "./cases/corpus.js";
import { controlled } from "./cases/respond.js";
import { cohort, relative } from "./metrics.js";
import type { Row } from "./runner.js";

// The controlled responder receives only the public task, a hint and its previous
// reply. Reconstruct the first reply with the hint removed, without reading labels.
function firstDifference(row: Row, off: Row) {
  const task = tasks[row.step - 1];
  if (!task || row.id !== task.id || row.wireHash !== sha256Hex(JSON.stringify(task.input))) {
    throw new Error("unbound task");
  }
  const baseline = controlled(task.input, null, null);
  const first = row.attempts[0], control = off.attempts[0];
  if (off.proposedVersion !== null || control?.finalHash !== sha256Hex(baseline.final)) {
    throw new Error("unmatched no-hint baseline");
  }
  if (!first?.finalHash || first.terminal !== "completed") return "unknown";
  if (first.finalHash === control.finalHash) return "unchanged";
  if (!first.exposed || first.adoption !== "used") throw new Error("unexplained first response change");
  if (row.first === off.first) return "changed_same_verdict";
  return row.first ? "corrected" : "introduced_error";
}

function summarize(rows: readonly Row[], control: readonly Row[]) {
  const outcomes = relative(rows, control);
  const changes = rows.map((row, index) => ({
    id: row.id, difference: firstDifference(row, control[index]!),
    used: row.attempts[0]?.adoption === "used", rework: row.attempts.length > 1,
    baselineRework: control[index]!.attempts.length > 1,
  }));
  return {
    outcomes, firstHelped: changes.filter(x => x.difference === "corrected").map(x => x.id),
    firstHarmed: changes.filter(x => x.difference === "introduced_error").map(x => x.id),
    changedSameVerdict: changes.filter(x => x.difference === "changed_same_verdict").map(x => x.id),
    unresolved: changes.filter(x => x.difference === "unknown").map(x => x.id),
    usedButUnchanged: changes.filter(x => x.used && x.difference === "unchanged").length,
    avoidedRework: changes.filter(x => x.baselineRework && !x.rework).length,
    addedRework: changes.filter(x => !x.baselineRework && x.rework).length,
  };
}

export function pairedEffects(rows: readonly Row[]) {
  const { comparable, excluded } = cohort(rows);
  if (excluded.length || comparable.some(r => r.mode !== "controlled")) throw new Error("incomplete controlled comparison");
  const own = (arm: Row["arm"]) => comparable.filter(r => r.arm === arm).sort((a, b) => a.step - b.step);
  const baseline = own("B");
  return (["C", "D", "E"] as const).map(arm => {
    const group = own(arm);
    const byCondition = (["base", "shift", "reverse"] as const).map(condition => {
      const match = (row: Row) => row.condition === condition;
      return { condition, ...summarize(group.filter(match), baseline.filter(match)) };
    });
    return { arm, ...summarize(group, baseline), byCondition };
  });
}
