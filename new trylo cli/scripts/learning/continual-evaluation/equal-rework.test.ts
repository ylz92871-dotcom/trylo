import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { testScratchPath } from "../../../src/internal/testing/scratch.js";
import { isolation } from "./checks.js";
import { pairedEffects } from "./paired-effects.js";
import { planFor, offline, controls } from "./protocol.js";
import { execute } from "./runner.js";
import { local } from "./transport.js";

test("equal rework has its own registration, cannot widen live calls or change a frozen schedule", async () => {
  const original = planFor();
  const balanced = planFor(offline, "equal-rework");
  assert.notEqual(original.registration, balanced.registration);
  assert.equal(original.policies.D, "continuous");
  assert.throws(() => planFor({ ...offline, mode: "provider" }, "equal-rework"), /offline only/);
  assert.equal(balanced.schema, 2);
  const changed = { ...balanced, reworkArms: ["D"] as const };
  await assert.rejects(execute(changed, local, { dir: "unused", workspace: "unused" }), /registration/);
});

test("same unassisted first response has the same rework opportunity across B–E", async t => {
  const dir = mkdtempSync(testScratchPath("central-equal-rework-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const plan = planFor(offline, "equal-rework");
  const { rows } = await execute(plan, local, { dir, workspace: dir });
  const { audits } = await isolation(rows, dir);
  assert.ok(audits.every(audit => audit.balance >= 0));
  const same = rows.filter(r => r.arm === "D" && !r.proposedVersion &&
    rows.some(b => b.arm === "B" && b.id === r.id && b.attempts.length === 2));
  assert.ok(same.length > 0);
  for (const row of same) {
    const control = rows.find(b => b.arm === "B" && b.id === row.id)!;
    assert.deepEqual(row.attempts.map(a => a.finalHash), control.attempts.map(a => a.finalHash));
  }
  for (const arm of ["B", "C", "D", "E"]) {
    const own = rows.filter(row => row.arm === arm);
    assert.ok(own.some(row => row.attempts.length === 2));
    assert.ok(own.some(row => row.attempts.length === 1));
    assert.ok(own.every(row => row.spent <= controls.perTask && row.attempts.length <= controls.maxAttempts));
  }
  assert.ok(rows.every(r => r.arm !== "A" || r.attempts.length === 1));
  for (const e of pairedEffects(rows)) {
    assert.equal(e.firstHelped.length, e.outcomes.up);
    assert.equal(e.firstHarmed.length, e.outcomes.down);
    assert.ok(e.usedButUnchanged > 0);
    assert.equal(e.unresolved.length, 0);
  }
  assert.throws(() => pairedEffects(rows.slice(1)), /incomplete/);
  const altered = rows.map(r => r.arm === "B" ? { ...r, attempts: [] } : r);
  assert.throws(() => pairedEffects(altered), /unmatched/);
});
