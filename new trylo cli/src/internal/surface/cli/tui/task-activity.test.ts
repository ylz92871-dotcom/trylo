import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionRecord } from "../../../ports/session.js";
import type { CliStreamEvent } from "../../../protocol/cli-stream.js";
import type { JsonObject } from "../../../protocol/envelope.js";
import { createChoice, type ChoiceRequest } from "./choice.js";
import { displayWidth } from "./columns.js";
import { emptyTuiState, reduceTuiEvent } from "./state.js";
import {
  restoredTaskActivity, showTaskActivity, taskActivityAfter, taskActivityDetails, taskActivitySummary, type TaskActivity,
} from "./task-activity.js";
import { colorPaint, stripAnsi } from "./theme.js";

const fresh = emptyTuiState({
  sessionId: "session", providerId: "fixture", model: "fixture",
  contextTokenLimit: undefined, maxIterations: undefined,
});

const result = {
  type: "tool_result", toolCallId: "call", status: "succeeded", output: "", truncated: false,
} as const;

const spawn = {
  type: "subagent", kind: "spawn", id: "worker-1", status: "running",
  displayName: "阿洛", teamRunId: "team-1", memberId: "m1", agentType: "reviewer", prompt: "验证输入",
} as const;

test("the TUI retains a team member even before its first tool call", () => {
  const state = reduceTuiEvent(fresh, spawn);
  assert.notDeepEqual(state, fresh);
  assert.match(taskActivityDetails(state.taskActivity, "agents"), /团队.*运行中/);
});

test("a committed mutation survives even when the tool echo has no path", () => {
  const patch = { ...result, name: "apply_patch" };
  const event: CliStreamEvent = { ...patch, fileChanges: [{ path: "app.ts", kind: "patched" }] };
  assert.notDeepEqual(reduceTuiEvent(fresh, event), reduceTuiEvent(fresh, patch));
  assert.match(taskActivityDetails(reduceTuiEvent(fresh, event).taskActivity, "changes"), /文件变更 1 次/);
});

test("todo progress survives settlement independently of the checkbox echo", () => {
  const settle = (content: string) => reduceTuiEvent(reduceTuiEvent(fresh, {
    type: "tool_use", toolCallId: result.toolCallId, name: "todo_write",
    input: { todos: [{ content, status: "in_progress" }] },
  }), result);
  assert.notDeepEqual(settle("校验输入"), settle("跑回归"));
  assert.match(taskActivityDetails(settle("校验输入").taskActivity, "todos"), /待办 0\/1.*校验输入/);
});

async function view(activity: TaskActivity | undefined, kind: "agents" | "changes" | "todos", pick = 0, columns = 80) {
  const requests: ChoiceRequest[] = [];
  let output = "";
  await showTaskActivity({
    size: () => ({ columns, rows: 18 }), paint: colorPaint(),
    readLine: async () => assert.fail("the existing selector owns input"),
    choose: async request => {
      requests.push(request);
      return request.items[pick]?.id;
    },
    write: text => { output += text; },
  }, activity, kind);
  const text = stripAnsi(output);
  for (const line of text.split("\n")) assert.ok(displayWidth(line) < columns, line);
  return { requests, text, output };
}

test("sparse member reports, tools and budgets stay distinct from verified state", async () => {
  const update = { type: "subagent", kind: "update", id: spawn.id, status: "running", round: 1 } as const;
  let current = taskActivityAfter(undefined, spawn);
  current = taskActivityAfter(current, { ...update, observation: { id: "t", kind: "thinking", text: "private", round: 1 } });
  current = taskActivityAfter(current, { ...update, observation: {
    id: "read", kind: "tool", tool: "read_file", input: { path: "secret" }, round: 1,
  } });
  current = taskActivityAfter(current, { ...update, activity: { id: "read", kind: "result", ok: true } });
  current = taskActivityAfter(current, { ...update, observation: {
    id: "r", kind: "report", round: 1, reportState: "blocked", text: "缺少说明\x1b[2J",
  } });
  current = taskActivityAfter(current, { ...update, status: "waiting",
    budget: { tokensUsed: 30, tokenLimit: 100, tokensRemaining: 70, timeoutMode: "active" },
    delivery: { submissionId: "s", state: "answered", round: 1, parentToolCallId: "parent" },
  });
  const { requests, text } = await view(current, "agents");
  assert.match(text, /阿洛.*reviewer.*第 1 轮/);
  assert.match(text, /等待中/);
  assert.match(text, /读取成功/);
  assert.match(text, /成员报告.*受阻.*缺少说明/);
  assert.match(text, /已答复/);
  assert.match(text, /30 \/ 100 tokens/);
  assert.doesNotMatch(text + JSON.stringify(requests), /private|secret|\x1b|\\u001b/);

  const next = taskActivityAfter(current, { ...update, round: 2, prompt: "重新验证" });
  assert.doesNotMatch((await view(next, "agents")).text, /读取成功|缺少说明|已答复/);
  assert.equal(taskActivityAfter(next, update), next);
  const end = taskActivityAfter(next, { ...update, round: 2, kind: "end", status: "failed", error: "读取失败" });
  assert.equal(taskActivityAfter(end, { ...update, round: 2 }), end);
  assert.match((await view(end, "agents")).text, /错误.*读取失败/);
});

test("resumed member replaces its parked execution and leaves other members intact", async () => {
  const other = taskActivityAfter(undefined, { ...spawn, id: "other", displayName: "协调员" });
  const parked = taskActivityAfter(other, { ...spawn, kind: "end", status: "done", parked: true });
  assert.match(taskActivityDetails(parked, "agents"), /已暂存/);
  const resumed = taskActivityAfter(parked, { ...spawn, id: "next", resumedFrom: spawn.id, taskId: spawn.id, round: 2 });
  const { requests, text } = await view(resumed, "agents", 1);
  assert.equal(requests[0]?.items.length, 2);
  assert.match(text, /接续自.*worker-1/);
  assert.doesNotMatch(text, /暂存/);
  assert.equal((await view(resumed, "agents", -1)).text, "");
});

test("a valid todo snapshot replaces the full list, failed, malformed and partial snapshots leave it intact", async () => {
  const todos = [
    { content: "检索", status: "completed" }, { content: "运行用例", status: "in_progress", activeForm: "正在验证" },
  ];
  const write = { name: "todo_write", input: { todos } };
  const current = taskActivityAfter(undefined, { ...result, truncated: true }, write);
  assert.match(taskActivityDetails(current, "todos"), /待办 1\/2.*正在验证/);
  const { requests, text } = await view(current, "todos", 1);
  assert.match(requests[0]?.items[0]?.label ?? "", /已完成/);
  assert.equal(requests[0]?.initialId, requests[0]?.items[1]?.id);
  assert.match(text, /运行用例\n.*正在验证/);

  const read = { ...result, name: "todo_read", output: JSON.stringify({ todos: [{ content: "收尾", status: "pending" }] }) };
  for (const event of [
    { ...read, status: "failed" }, { ...read, truncated: true }, { ...read, output: "not JSON" },
    { ...read, output: JSON.stringify({ todos: [todos[0], { content: "x", status: "failed" }] }) },
  ]) assert.equal(taskActivityAfter(current, event), current);
  const next = taskActivityAfter(current, read);
  assert.equal(taskActivityDetails(next, "todos"), "待办 0/1");
  assert.equal(taskActivityAfter(next, { ...read, output: "todo list is empty" }), undefined);
  assert.equal(taskActivityAfter(next, result, { name: "todo_write", input: { todos: [] } }), undefined);
  const team = taskActivityAfter(current, { ...spawn, status: "waiting", kind: "update" });
  assert.ok(team);
  assert.match(taskActivitySummary(team)[0] ?? "", /团队/);
  assert.equal(taskActivitySummary(taskActivityAfter(team, { ...read, output: "todo list is empty" })!).length, 1);
});

test("each committed path and media receipt is searchable, wrapped and separately selectable", async () => {
  const patch: CliStreamEvent = { ...result, name: "apply_patch", fileChanges: [
    { kind: "moved", from: "原目录/a.ts", path: "src/a.ts" },
    { kind: "patched", path: "src/b.ts", preview: "-旧\n+新\x1b[2J", truncated: true },
  ] };
  assert.equal(taskActivityAfter(undefined, { ...patch, status: "failed" }), undefined);
  const edits = taskActivityAfter(undefined, patch);
  const artifact = { path: "生成/图.png", mimeType: "image/png", size: 1234, sha256: "a".repeat(64) };
  const current = taskActivityAfter(edits, { ...result, name: "image_generate", generatedMedia: [artifact] });
  assert.match(taskActivityDetails(current, "changes"), /文件变更 2 次.*媒体 1 件/);
  const { requests, text } = await view(current, "changes", 0, 22);
  assert.match(text, /图.png/);
  assert.match(text, /SHA-256/);
  assert.equal(requests[0]?.items.length, 3);
  const choice = createChoice(requests[0]!);
  choice.key({ kind: "paste", text: "a.ts" });
  assert.match(choice.rows(64).join("\n"), /移动.*原目录.*src\/a.ts/);
  const moved = await view(current, "changes", 1);
  assert.match(moved.text, /原目录.*→.*src\/a.ts/);
  const diff = await view(current, "changes", 2);
  assert.match(diff.output, /\x1b\[31m-旧/);
  assert.match(diff.output, /\x1b\[32m\+新/);
  assert.match(diff.text, /已截断/);
  assert.doesNotMatch(diff.text, /\x1b/);
  assert.match((await view(undefined, "changes")).text, /暂无/);
});

function record(sequence: number, turnId: string, kind: string, payload: JsonObject): SessionRecord {
  const at = "2026-12-12T00:00:00.000Z";
  return { sequence, formatVersion: "1", type: "envelope", sessionId: "s", turnId, at,
    payload: { envelope: { protocolVersion: "0.0", eventId: "event-" + sequence, sequence, kind, payload,
      sessionId: "s", turnId, producerSequence: sequence, producerId: "loop", timestamp: at } } };
}

test("restore translates successive turns, keeps late member events historical and never binds a stale call", async () => {
  const input = { todos: [{ status: "pending", content: "保存报告" }] };
  const use = { toolCallId: "t", name: "todo_write", arguments: input };
  const activity = restoredTaskActivity([
    record(1, "one", "tool_use", use),
    record(2, "one", "tool_result", { toolCallId: "t", status: "succeeded" }),
    record(3, "one", "tool_use", { ...use, arguments: { todos: [] } }),
    record(4, "one", "terminal", { reason: "completed" }),
    record(5, "one", "subagent_spawn", { subagentId: "s", agentType: "reviewer" }),
    record(6, "two", "tool_result", { toolCallId: "t", status: "succeeded" }),
    record(7, "two", "tool_use", { toolCallId: "w", name: "write_file", arguments: { path: "result.txt" } }),
    record(8, "two", "tool_result", { toolCallId: "w", status: "succeeded",
      value: { fileWrite: { kind: "file_write", mode: "created", path: "result.txt" } } }),
  ]);
  assert.ok(activity);
  assert.equal(taskActivitySummary(activity).length, 3);
  assert.match((await view(activity, "todos")).text, /保存报告/);
  assert.match((await view(activity, "agents")).text, /上次运行中/);
  assert.match((await view(activity, "changes")).text, /新建.*result.txt/);
});
