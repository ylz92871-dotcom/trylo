import assert from "node:assert/strict";
import test from "node:test";
import { contentHashOf } from "../../../src/internal/learning/control/hash.js";
import { controlled } from "./fixtures/responses.js";
import { tasks } from "./fixtures/tasks.js";
import { arms, controls, freezePlan, mismatches } from "./protocol.js";
import { prepare, run } from "./run.js";
import { payback, report } from "./metrics.js";

test("preregistered units rotate, share inputs and seed, and reject post-selection", () => {
  const plan = freezePlan();
  const copies = new Map<string, Set<string>>();
  const batch = run(plan, request => {
    assert.deepEqual(Object.keys(request).sort(), ["hint", "input", "previous", "taskId"]);
    const inputs = copies.get(request.taskId) ?? new Set<string>();
    inputs.add(request.input);
    copies.set(request.taskId, inputs);
    return controlled(request);
  });
  assert.equal(batch.rows.length, tasks.length * 4);
  assert.equal(new Set(batch.rows.map(row => row.scope)).size, batch.rows.length);
  assert.deepEqual(plan.cases.slice(0, 4).map(row => row.order[0]), arms);
  for (const row of plan.cases) {
    const block = batch.rows.filter(trial => trial.id === row.id);
    assert.deepEqual(block.map(trial => trial.arm), row.order);
    assert.equal(copies.get(row.id)?.size, 1);
    assert.ok(block.every(trial => trial.initial === plan.assetHash));
    assert.ok(block.filter(trial => trial.arm === "frozen").every(trial => trial.assetState === plan.assetHash));
    assert.deepEqual(block.find(trial => trial.arm === "none")!.attempts[0],
      block.find(trial => trial.arm === "retry")!.attempts[0]);
  }
  assert.deepEqual(batch, run(freezePlan()));
  plan.cases.reverse();
  assert.throws(() => run(plan), /registration/);
});

test("discovery evidence changes only the feedback copy, including when run first", () => {
  const frozen = prepare("frozen"), changed = prepare("feedback");
  assert.equal(changed.initial, frozen.initial);
  assert.equal(contentHashOf(frozen.archive), frozen.initial);
  assert.notEqual(contentHashOf(changed.archive), frozen.initial);
  assert.equal(changed.feedback.filter(row => row.applied).length, 2);
  assert.deepEqual(prepare("frozen"), frozen);
  const noEvidence = prepare("feedback", request => ({ ...controlled(request), adoption: "declined" }));
  assert.deepEqual(noEvidence.archive, frozen.archive);
  assert.deepEqual(prepare("feedback"), changed);
  assert.deepEqual(prepare("none").archive, []);
});

test("retain failure mass and unpriced reservations, exclude the drift control from every contrast", () => {
  const result = report(run(freezePlan()));
  for (const contrast of result.comparisons) {
    assert.equal(contrast.n, tasks.length - 1);
    assert.deepEqual(contrast.excluded, ["drift"]);
    assert.equal(contrast.wins + contrast.losses + contrast.ties, contrast.n);
  }
  for (const { arm, execution, policy } of result.assigned) {
    assert.equal(execution.assigned, tasks.length);
    assert.equal(execution.notStarted, 1);
    assert.equal(execution.reservedUnknown, controls.perAttempt);
    assert.equal(execution.supplements, 1);
    assert.equal(policy.simulatedUnits + policy.reservedUnknown + policy.remaining, controls.total);
    assert.ok(policy.remaining >= 0);
    assert.equal(policy.simulatedUnits > execution.simulatedUnits, arm === "feedback" || arm === "frozen");
  }
  const retry = result.assigned.find(row => row.arm === "retry")!.execution;
  assert.equal(retry.rework, 3);
  assert.equal(retry.repeatedFailures, 1);
  assert.equal(retry.finalComplete - retry.firstComplete, 2);
  assert.ok(result.assigned.some(row => row.execution.misuse > 0));
  assert.ok(result.rows.some(row => row.terminal === "no_result"));
  assert.ok(result.rows.some(row => row.terminal === "failed" && !row.issues.length));
  assert.ok(result.rows.some(row => row.terminal === "timeout"));
  assert.ok(result.policy.every(row => row.simulatedNetSaving === null && row.payback.tasks === null));
});

test("a retry cannot reset the task budget, exceed output or consume an unpriced reservation twice", () => {
  const plan = freezePlan();
  for (const charge of [{ input: 10, output: controls.output + 1 }, { input: controls.perAttempt, output: 1 }]) {
    assert.throws(() => run(plan, request => ({ ...controlled(request), charge })), /reservation/);
  }
  const charged = run(plan, request => request.taskId === "order"
    ? { ...controlled(request), charge: null } : controlled(request));
  const retry = charged.rows.find(row => row.arm === "retry" && row.id === "order")!;
  assert.equal(retry.debit, controls.perTask);
  assert.equal(retry.attempts.length, 2);
  assert.ok(charged.rows.every(row => row.debit <= controls.perTask));
  assert.throws(() => run(plan, request => ({ ...controlled(request), adoption: "used" })), /without an asset/);
});

test("all frozen conditions participate in the comparison, even if only one changed", () => {
  const current = freezePlan().cases[0]!.reference;
  assert.deepEqual(mismatches(current, { ...current }), []);
  for (const key of ["inputHash", "initialStateHash", "model", "provider", "environment", "permissions", "tools",
    "perTask", "total", "output", "expectedHash", "perAttemptMs"]) {
    assert.deepEqual(mismatches(current, { ...current, [key]: "drift" }), [key]);
  }
});

test("missing delivery cannot create a fielding and changing only discovery feedback cannot cross arms", () => {
  const { rows } = run(freezePlan());
  const withheld = run(freezePlan(), request => request.taskId.startsWith("prior-")
    ? { ...controlled(request), adoption: "declined" } : controlled(request)).rows;
  const other = (trial: typeof rows[number]) => trial.arm !== "feedback";
  assert.deepEqual(rows.filter(other), withheld.filter(other));
  assert.notDeepEqual(rows.filter(row => !other(row)), withheld.filter(row => !other(row)));
  const withoutStart = rows.filter(row => row.arm === "frozen" && ["unavailable", "cutoff"].includes(row.id));
  assert.ok(withoutStart.every(row => row.attempts[0]?.selected && !row.attempts[0].exposed));
});

test("a reported cost is recoverable only with positive comparable savings", () => {
  assert.deepEqual(payback(100, 30), { status: "estimated", tasks: 4 });
  assert.equal(payback(100, 0).status, "no_positive_saving");
  assert.equal(payback(100, -1).tasks, null);
  assert.equal(payback(null, 10).status, "unknown");
  assert.equal(payback(100, null).tasks, null);
});

test("a missing branch cannot become an observed loss or disappear from the paired denominator silently", () => {
  const batch = run(freezePlan());
  const rows = batch.rows.filter(row => row.arm !== "feedback" || row.id !== "order");
  const comparison = report({ ...batch, rows }).comparisons.find(row => row.candidate === "feedback")!;
  assert.deepEqual(comparison.excluded, ["order", "drift"]);
  assert.equal(comparison.n, tasks.length - 2);
});
