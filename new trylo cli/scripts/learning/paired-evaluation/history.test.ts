import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { available, site } from "./archive-source.js";
import { history } from "./history.js";
import { digests } from "./fixtures/archives.js";

test("a different machine with no archives gets no paired measurement or invented usage", async () => {
  const empty = await history("../_workspace/tmp/trylo-pro-05-20261212/absent");
  assert.ok(empty.boards.every(row => row.diagnostic.status === "missing"));
  assert.equal(empty.d2.pairedTasks, 0);
  assert.equal(empty.d2.difference, null);
  assert.equal(empty.policy.netSavings, null);
  await assert.rejects(available(async () => { throw new Error("archive digest mismatch"); }), /mismatch/);
  await assert.rejects(site(".").read("../profile/sessions/private"), /unregistered/);
});

test("frozen trial only: independently verify both exact D2 receipts, usage and whole-policy gaps", async context => {
  const root = "../_workspace/tasks/overnight-learning-20261203/live";
  if (!Object.keys(digests).every(file => existsSync(join(root, file)))) {
    context.skip("incomplete historical trial, independent controls in checker.test");
    return;
  }
  const { d2, boards, policy, unpaired } = await history(root);
  const { learned, readonly, earlierSameTask } = d2;
  assert.equal(d2.pairedTasks, 1);
  assert.equal(d2.sameTools, false);
  assert.equal(d2.sameAllowList, false);
  assert.ok(learned.status === "present" && readonly.status === "present");
  const l = learned.value, r = readonly.value;
  assert.equal(l.items, 36);
  assert.equal(l.inputHash, r.inputHash);
  assert.equal(l.promptHash, r.promptHash);
  assert.equal(l.common, r.common);
  assert.ok(l.receipt?.status === "present" && l.receipt.value.used && l.receipt.value.toolData);
  assert.ok(r.receipt?.status === "present" && !r.receipt.value.used);
  assert.deepEqual([l.verdict.content, r.verdict.content], [true, false]);
  assert.ok("trimmed" in r.verdict);
  assert.deepEqual(r.verdict.trimmed, [13]);
  assert.deepEqual([l.verdict.format, r.verdict.format, l.verdict.pass, r.verdict.pass], [false, false, false, false]);
  assert.deepEqual([l.usage?.total, r.usage?.total, d2.difference?.total], [13056, 8725, 4331]);
  assert.equal(earlierSameTask.candidate.status, "present");
  assert.ok(earlierSameTask.candidate.value.mountFailure);
  assert.equal(earlierSameTask.candidate.value.terminal, "not_started");
  assert.equal(earlierSameTask.candidate.value.usage, null);
  assert.equal(earlierSameTask.control.status, "present");
  assert.equal(earlierSameTask.control.value.usage?.total, 6678);
  assert.deepEqual(earlierSameTask.control.value.verdict,
    { content: true, format: false, pass: false, error: "format" });
  assert.ok(unpaired.tally.status === "present" && !unpaired.tally.value.verdictAgainstArchivedReference.pass);
  assert.ok(unpaired.h.status === "present" && unpaired.h.value.terminal === "unknown");
  const diagnostics = boards.map(row => {
    assert.equal(row.diagnostic.status, "present");
    return row.diagnostic.value;
  });
  assert.deepEqual(diagnostics.map(row => row.runtime.registeredComparisonWindows), [0, 0, 0]);
  assert.deepEqual(diagnostics.map(row => row.spending.central.reportedTokens), [188496, 232036, 143858]);
  assert.deepEqual(diagnostics.map(row => row.spending.central.unknownReservedTokens), [0, 95571, 170416]);
  assert.equal(policy.pairedTasks, 0);
  assert.equal(policy.paybackTasks, null);
  assert.doesNotMatch(JSON.stringify({ d2, boards }), /lastMessage|reasoning_delta|snake_case_09/);
});
