import assert from "node:assert/strict";
import { test } from "node:test";
import type { CliStreamEvent } from "../../../protocol/cli-stream.js";
import type { WorkflowStreamEvent } from "../../../protocol/workflow-stream.js";
import { displayWidth } from "./columns.js";
import { emptyTuiState, reduceTuiEvent } from "./state.js";

const initial = emptyTuiState({
  sessionId: "local", model: "fixture", providerId: "fixture", maxIterations: undefined, contextTokenLimit: undefined,
});
const member = { type: "subagent", id: "child", kind: "spawn", status: "running", displayName: "阿洛" } as const;
const goal = { type: "goal_state", version: 1, goal: {
  objective: "private", status: "active", tokensUsed: 0, createdAtTurn: "a", updatedAtTurn: "a",
} } as const;
const workflow: WorkflowStreamEvent = {
  type: "workflow_state", version: 1, sessionId: "local", workflowVersionId: "v1", traceId: "t1",
  state: "running", outcome: "unknown", steps: [],
};
const step = { nodeId: "校验", status: "passed", input: "private", output: "private", evidenceRefs: [] } as const;

function timeline(...events: CliStreamEvent[]) {
  return events.reduce((state, event) => reduceTuiEvent(state, event), initial).lines;
}

test("member lifecycle, goal status and checkpoint progress appear once in the TUI timeline", () => {
  const lines = timeline(member, goal, { ...workflow, steps: [step] });
  assert.deepEqual(lines.map(line => line.milestone), ["agent", "goal", "workflow"]);
  assert.match(lines[0]!.text, /阿洛/);
  assert.match(lines[1]!.text, /进行中/);
  assert.match(lines[2]!.text, /校验/);
});

test("member activity, reports and stale updates do not repeat real transitions or disclose bodies", () => {
  const update = { type: "subagent", id: member.id, kind: "update", status: "running", round: 2 } as const;
  const waiting = { ...update, status: "waiting", result: "private" } as const;
  const lines = timeline(
    { ...member, prompt: "private" }, { ...update, activity: { id: "read", kind: "tool", tool: "read_file" } },
    { ...update, observation: { kind: "report", id: "r", round: 2, text: "private", reportState: "blocked" } },
    waiting, waiting, { ...update, round: 1 }, { ...update, round: 3 },
    { ...update, kind: "end", status: "failed", round: 3, error: "private" }, { ...update, round: 3 },
  );
  assert.deepEqual(lines.map(line => line.tone), ["tool", "warning", "tool", "danger"]);
  assert.match(lines[1]!.text, /等待/);
  assert.match(lines[3]!.text, /失败/);
  for (const line of lines) {
    assert.match(line.text, /阿洛/);
    assert.doesNotMatch(line.text, /private/);
  }
});

test("parked members are distinguished from completed members and control characters are clipped safely", () => {
  const tail = { ...member, kind: "end", status: "done", displayName: "\x1b[2J\n" + "测".repeat(350) } as const;
  const parked = timeline({ ...tail, parked: true });
  assert.match(parked[0]!.text, /已暂存/);
  assert.doesNotMatch(parked[0]!.text, /已完成|[\n\x1b]/);
  assert.ok(displayWidth(parked[0]!.text) < 80);
  assert.equal(timeline(tail, tail)[0]?.tone, "success");
});

test("goal milestones ignore usage, notes and heartbeat changes but preserve real endings", () => {
  const update = { ...goal, goal: { ...goal.goal, tokensUsed: 32, note: "private", updatedAtTurn: "b" } };
  const lines = timeline(goal, update,
    { type: "usage", usage: { inputTokens: 32, outputTokens: 12, totalTokens: 44 } },
    { ...goal, goal: { ...goal.goal, status: "budget_exhausted" } },
    { ...goal, goal: { ...goal.goal, status: "complete" } },
  );
  assert.deepEqual(lines.map(line => line.tone), ["tool", "warning", "success"]);
  assert.match(lines[1]!.text, /预算用尽/);
  assert.match(lines[2]!.text, /已达成/);
  assert.doesNotMatch(JSON.stringify(lines), /private/);
});

test("checkpoint boundaries, retries and verified outcomes are independent from cost and other sessions", () => {
  const first = { ...workflow, steps: [step] };
  const retry = { ...first, steps: [{ ...step, status: "failed" }] } as const;
  const finished = { ...first, state: "completed" } as const;
  const lines = timeline(
    { ...workflow, sessionId: "other" }, first,
    { ...first, cost: { tokens: 100, wallMs: 800 } }, retry, retry,
    { ...first, steps: [step, step] }, finished, { ...finished, outcome: "success" },
  );
  assert.equal(lines.length, 5);
  assert.match(lines[0]!.text, /检查点 1.*校验.*通过/);
  assert.match(lines[1]!.text, /校验.*失败/);
  assert.equal(lines[1]!.tone, "danger");
  assert.match(lines[2]!.text, /检查点 2/);
  assert.doesNotMatch(lines[3]!.text, /已完成/);
  assert.equal(lines[3]!.tone, "warning");
  assert.equal(lines[4]!.tone, "success");
  assert.doesNotMatch(JSON.stringify(lines), /private/);
});
