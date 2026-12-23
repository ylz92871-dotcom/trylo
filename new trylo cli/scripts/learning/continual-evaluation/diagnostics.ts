import { tasks } from "./cases/corpus.js";
import { absent, local } from "./transport.js";
import { cohort } from "./metrics.js";
import { type Row, attemptTask } from "./runner.js";
import { controls } from "./protocol.js";
import type { Slot } from "./method.js";

// Faults replay the same task. They exercise bookkeeping and have zero sample weight.
export async function faults(observations: readonly Row[]) {
  const slot: Slot = { version: "probe", proposal: "diagnostic", niche: "diagnostic", hint: "probe",
    message: "probe", source: "seed", why: "fault injection" };
  const injected = ["not_started", "failed", "timeout", "no_result", "cancelled", "unknown"] as const;
  const rows = [];
  for (const status of injected) {
    const transport = { ...local, send: async () => absent(status) };
    rows.push(await attemptTask(tasks[0]!, slot, transport, "D", controls.perTask));
  }
  const unit = tasks[0]!;
  const changed = observations.filter(r => r.id === unit.id).map(r =>
    r.arm === "D" ? { ...r, issues: ["output_capacity"], match: "drift" } : r);
  const drift = cohort(changed, [unit]);
  if (drift.comparable.length) throw new Error("capacity mismatch failed to exclude block");
  return { independentTasks: 0, id: unit.id, rows, capacityDrift: drift.excluded };
}
