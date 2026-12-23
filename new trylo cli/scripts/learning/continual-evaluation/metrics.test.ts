import test from "node:test";
import assert from "node:assert/strict";
import { cohort, relative, totals, report } from "./metrics.js";
import { tasks, type Task } from "./cases/corpus.js";
import { arms, type Arm } from "./protocol.js";
import { type Row, attemptTask } from "./runner.js";
import { absent, local } from "./transport.js";

const board = { sequence: 0, assets: 0, assetBytes: 0, archiveHash: "seed", boardHash: "same", fieldings: 0 };
function row(task: Task, arm: Arm, pass = true, cost = 10): Row {
  const { id, step, family, domain, kind, condition } = task;
  return { id, step, family, domain, kind, condition, mode: "controlled", scope: arm + "/" + id, arm, match: "fixed", wireHash: "same",
    issues: [], before: board, after: board, origin: "none", proposedVersion: null, history: [], acquisition: 0,
    remaining: 0, terminal: "completed", spent: cost, first: pass, final: pass, reason: null,
    attempts: [{ terminal: "completed", selected: null, exposed: null, adoption: "none", delivery: "accepted",
      usage: { input: cost, output: 0 }, known: cost, held: 0, contextChars: 0, finalHash: "reply", nonUse: "off",
      verdict: { pass, error: pass ? null : "content", correction: null } }] };
}
const transfer = tasks.find(t => t.kind === "transfer")!;
const empty = { version: null, hint: null, message: null, proposal: null, niche: null, source: "none", why: "off" } as const;

test("unknown costs stay unknown, failed transports retain assignment but do not establish negative transfer", async () => {
  const failure = await attemptTask(transfer, empty, { ...local, send: async () => absent("timeout") }, "D", 32000);
  const bad = { ...row(transfer, "D"), ...failure }, other = row(transfer, "B");
  const result = relative([bad], [other]);
  assert.equal(result.net, null);
  assert.equal(result.rawSaving, null);
  assert.equal(result.n, 1);
  assert.equal(result.transfer.negative, 0);
  assert.equal(totals([bad]).firstRate, 0);
  assert.equal(totals([bad]).work.held, 16000);
  assert.equal(relative([other], [bad]).transfer.positive, 0);
});

test("unused reservations and unavailable calls do not inflate attempt counts", async () => {
  const failure = await attemptTask(transfer, empty, { ...local, send: async () => absent("not_started") }, "D", 32000);
  const stats = totals([{ ...row(transfer, "D"), ...failure }]);
  assert.equal(stats.attempts, 0);
  assert.equal(stats.terminal.not_started, 1);
  assert.equal(stats.meanAttemptsCompleted, null);
});

test("last demonstrated success before a shift anchors the returning family even if transfer failed", () => {
  const result = report(tasks.flatMap(t => arms.map(a => row(t, a, !["transfer", "return"].includes(t.kind)))));
  assert.equal(result.summary[0]!.retention.eligible, 6);
  assert.equal(result.summary[0]!.retention.lost, 6);
});

test("missing arm, duplicate arm and altered capacity invalidate all pairs, never just one side", () => {
  const rows = arms.map(arm => row(transfer, arm));
  for (const broken of [rows.slice(1), [...rows, rows[0]!], [...rows.slice(1), { ...rows[0]!, issues: ["output"] }]]) {
    const { comparable, excluded } = cohort(broken, [transfer]);
    assert.equal(comparable.length, 0);
    assert.equal(excluded[0]?.id, transfer.id);
  }
  assert.equal(cohort(rows, [transfer]).comparable.length, 5);
});

test("a cheaper missed pass is not payback and wins elsewhere do not compensate it", () => {
  const a = row(transfer, "D", false, 1), b = row(transfer, "B");
  const c = row(tasks[0]!, "D"), d = row(tasks[0]!, "B", false);
  const comparison = relative([a, c], [b, d]);
  assert.equal(comparison.rawSaving, 9);
  assert.equal(comparison.transfer.negative, 1);
  assert.equal(comparison.net, null);
  assert.equal(relative([c], [d]).wins, 1);
  assert.equal(relative([], []).net, null);
  assert.throws(() => relative([a], [d]), /unpaired/);
});

test("break-even uses cumulative setup and study costs, and can reverse", () => {
  const results = report(tasks.flatMap(t => arms.map(a => {
    const record = row(t, a, true, a === "B" ? 10 : 5);
    if (t.step === 1 && a === "D") record.acquisition = 11;
    if (t.step === 5 && a === "D") record.spent = record.attempts[0]!.known = 35;
    return record;
  })));
  const d = results.summary.find(s => s.arm === "D")!;
  assert.equal(d.firstPositiveAtEqualOrHigherQuality, 3);
  assert.equal(d.sustainedPayback, 9);
  assert.equal(d.versusB.net, 319);
});

test("recurrence requires an earlier comparable error under the same condition", () => {
  const rows = tasks.filter(t => t.family === "data").map(t => row(t, "D", false));
  const { repeat } = totals(rows);
  assert.equal(repeat.atRisk, 9);
  assert.equal(repeat.same, 9);
  assert.equal(totals(rows.slice(0, 1)).repeat.rate, null);
});
