import assert from "node:assert/strict";
import { test } from "node:test";
import { SubagentGovernanceTracker } from "./governance.js";
import { isSubagentBudgetSnapshot } from "../protocol/subagent-budget.js";
import { RECONFIGURE_AGENT_BINDING, RESUME_AGENT_BINDING, SPAWN_AGENT_BINDING } from "./control-bindings.js";

test("ordinary subagents have usage facts without an implicit token budget or deadline", () => {
  const timers: number[] = [];
  const tracker = new SubagentGovernanceTracker({ scheduler: delay => {
    timers.push(delay);
    return { cancel() {} };
  } });
  const allocation = tracker.allocate("long-task");

  try {
    assert.deepEqual(timers, []);
    tracker.recordUsage("long-task", 200_000, 100_000);
    assert.equal(allocation.abortController.signal.aborted, false);
    const snapshot = tracker.snapshot("long-task");

    assert.equal(snapshot?.tokensUsed, 300_000);
    assert.equal(snapshot?.tokenLimit, undefined);
    assert.equal(snapshot?.timeoutMs, undefined);
    assert.ok(isSubagentBudgetSnapshot(JSON.parse(JSON.stringify(snapshot))));
  } finally { tracker.dispose(); }
});

test("explicit subagent deadlines still arm a timer; token usage never aborts the run", () => {
  const timers: number[] = [];
  const tracker = new SubagentGovernanceTracker({ scheduler: delay => {
    timers.push(delay);
    return { cancel() {} };
  } });
  const allocation = tracker.allocate("limited", { timeoutMs: 600_000 });

  try {
    assert.deepEqual(timers, [600_000]);
    tracker.recordUsage("limited", 30, 21);
    assert.equal(allocation.abortController.signal.aborted, false);
    const snapshot = tracker.snapshot("limited");
    assert.equal(snapshot?.tokensUsed, 51);
    assert.equal(snapshot?.tokenLimit, undefined);
    assert.equal(snapshot?.timeoutMs, 600_000);
  } finally { tracker.dispose(); }
});

test("subagent control tools do not advertise a token budget", () => {
  for (const binding of [SPAWN_AGENT_BINDING, RESUME_AGENT_BINDING, RECONFIGURE_AGENT_BINDING]) {
    const properties = (binding.parameters as { properties?: Record<string, unknown> }).properties ?? {};
    assert.equal("token_budget" in properties, false, `${binding.name} must not expose token_budget`);
  }
  assert.match(SPAWN_AGENT_BINDING.description, /No cumulative token budget/);
});
