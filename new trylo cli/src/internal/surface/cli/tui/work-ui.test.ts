import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkflowStreamEvent } from "../../../protocol/workflow-stream.js";
import { createCommandMenu } from "./composer-commands.js";
import { createPainter } from "./painter.js";
import { emptyTuiState, reduceTuiEvent } from "./state.js";
import { promptLayout } from "./prompt-layout.js";
import { displayWidth } from "./columns.js";
import { noPaint } from "./theme.js";

const state = emptyTuiState({ sessionId: "s", workspaceRoot: "/work/project", providerId: "test", model: "local", maxIterations: 8, contextTokenLimit: undefined });
const snapshot: WorkflowStreamEvent = {
  type: "workflow_state", version: 1, sessionId: "s", traceId: "t", workflowVersionId: "wfl_review",
  state: "running", outcome: "unknown",
  steps: [{ nodeId: "检查文档", status: "passed", input: "in.md", output: "out.md", evidenceRefs: ["ev"] }],
};
const view = { text: "", cursor: 0, prompt: "", footer: undefined };

test("workflow and task operations are discoverable from home and the keyboard menu", () => {
  const home = promptLayout(view, { kind: "home", state }, { columns: 110, rows: 32 }, noPaint);
  assert.match(home.rows.join("\n"), /\/workflow/);
  assert.match(home.rows.join("\n"), /\/tasks/);
  for (const name of ["/workflow", "/tasks", "/goal", "/continue", "/agents", "/todos", "/changes"]) {
    assert.equal(createCommandMenu().selected(name)?.name, name);
  }
});

test("workflow progress is scoped to this session, updates in place and narrows without wrapping", () => {
  const initial = reduceTuiEvent(state, snapshot);
  const failed = reduceTuiEvent(initial, { ...snapshot, state: "failed", outcome: "failure" });
  const latest = reduceTuiEvent(failed, { ...snapshot, sessionId: "other", state: "completed", outcome: "success" });
  for (const columns of [42, 80, 124]) {
    const rows = promptLayout(view, { kind: "conversation", state: latest }, { columns, rows: 24 }, noPaint).rows;
    assert.match(rows.join("\n"), /失败/);
    assert.doesNotMatch(rows.join("\n"), /已完成/);
    assert.ok(rows.every(row => displayWidth(row) < columns));
  }
  assert.equal(latest.lines.length, failed.lines.length, "other sessions do not enter this timeline");
  assert.equal(failed.lines.length, initial.lines.length + 1, "only the changed workflow phase is appended");
});

test("running workflows show the actual checkpoint and goal next to the conversation on wide screens", () => {
  const writes: string[] = [];
  const painter = createPainter({
    readLine: async () => undefined, write: text => writes.push(text), size: () => ({ columns: 134, rows: 30 }),
    schedule: flush => flush(), captureView: () => view,
  }, 0);
  const active = reduceTuiEvent({ ...state, running: true }, { type: "goal_state", version: 1, goal: {
    objective: "验收任务", status: "active", tokensUsed: 82, createdAtTurn: "t", updatedAtTurn: "t",
  } });
  painter.request(reduceTuiEvent({ ...active, pending: { text: "正在阅读" } }, snapshot));
  const frame = writes.join("");
  assert.match(frame, /验收任务/);
  assert.match(frame, /检查文档/);
  assert.match(frame, /目标 · 进行中 +│  工作流/);
  assert.match(frame, /检查文档 通过 +│  [^\n]*1 个检查点/);
  assert.match(frame, /Trylo[\s\S]*正在阅读/);
  painter.dispose?.();
});
