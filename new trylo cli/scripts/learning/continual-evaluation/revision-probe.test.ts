import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { roots } from "./evidence.js";
import { revisionProbe } from "./revision-probe.js";

test("a corrected self-report stays one central assessment and is compared with the direct final reports", async t => {
  const scratch = await mkdtemp(join(roots().scratch, "revision-test-"));
  t.after(() => rm(scratch, { recursive: true }));
  const probe = await revisionProbe(scratch);
  const { revised, direct } = probe.syntheticSelfReports;

  assert.equal(revised.rawFeedback, 4);
  assert.equal(direct.rawFeedback, 3);
  assert.equal(revised.centralCorrections, 1);
  assert.equal(direct.centralCorrections, 0);
  assert.equal(revised.centralCurrentHash, direct.centralCurrentHash);
  assert.equal(direct.usageHelped, 1);
  assert.equal(direct.middle, 0);
  for (const view of [revised, direct]) {
    assert.equal(view.fielded, 3);
    assert.equal(view.centralAssessments, 3);
    assert.equal(view.centralHelped, 1);
    assert.equal(view.archiveHelped, view.usageHelped);
    assert.equal(view.adopted, 0);
    assert.equal(view.stable, 0);
  }

  const { unsupported, supported } = probe.syntheticAccounts;
  for (const [index, rows] of [unsupported, supported].entries()) {
    assert.deepEqual(rows.map(row => row.counterexamples), [0, 1, 2, 6]);
    assert.ok(rows.every(row => row.supports === index && row.selected + row.dormant === 1));
  }
  assert.deepEqual(unsupported.map(row => row.selected), [1, 1, 0, 0]);
  await assert.rejects(revisionProbe(scratch), /fresh/);
});
