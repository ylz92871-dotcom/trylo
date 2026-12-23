import assert from "node:assert/strict";
import { test } from "node:test";
import type { CliStreamEvent } from "../../../protocol/cli-stream.js";
import { displayWidth, renderTurnBody } from "./frame.js";
import { emptyTuiState, reduceTuiEvent, type TuiState } from "./state.js";
import { statusFields } from "./status-bar.js";
import { colorPaint, noPaint, stripAnsi } from "./theme.js";
import { showToolResult } from "./tool-result-details.js";

const initial = emptyTuiState({
  sessionId: "local", providerId: "fixture", model: "local", maxIterations: 8, contextTokenLimit: undefined,
});
const start = { type: "run_start", sessionId: "local", turnId: "t", providerId: "fixture", model: "local" } as const;
const read = { type: "tool_use", name: "read_file", input: { path: "src/首页.ts" }, toolCallId: "a" } as const;
const ok = { type: "tool_result", toolCallId: "a", status: "succeeded", durationMs: 39, output: "one\ntwo\nthree\n", truncated: false } as const;
const end = { type: "run_result", status: "completed", lastMessage: "", finishReason: "stop", sessionId: "local", turnId: "t",
  iterations: 2, durationMs: 1100, usage: { inputTokens: 123, outputTokens: 4, totalTokens: 127 } } as const;

function stream(...events: CliStreamEvent[]) {
  return events.reduce((state, event) => reduceTuiEvent(state, event), initial);
}

function draw(state: TuiState, width = 80, paint = noPaint) {
  return renderTurnBody(state, 0, width, false, paint, 0, "conversation");
}

test("parallel reads settle once per call, retaining the target, timing, and access to raw results", () => {
  const second = { ...read, toolCallId: "b", input: { path: "src/另一个.ts" } };
  const state = stream(start, read, second, ok);
  const active = draw(state);
  assert.equal(active.split("首页.ts").length, 2);
  assert.match(active, /✓.*首页.ts.*3 行.*\/details.*39ms/);
  assert.match(active, /另一个.ts.*进行中/);
  assert.doesNotMatch(active, /one|two|three/);
  assert.equal(state.toolResults[0]?.output, ok.output);

  const denied = reduceTuiEvent(state, { ...ok, toolCallId: "b", status: "failed", code: "permission_denied", message: "policy", output: "" });
  assert.match(draw(denied), /已拒绝.*另一个.ts/);
  assert.doesNotMatch(draw(denied), /进行中/);
});

test("repeated tool call ids never coalesce a request across an earlier result", () => {
  const state = stream(start, read, ok, read);
  assert.equal(draw(state).split("首页.ts").length, 3);
  assert.match(draw(state), /进行中/);
});

test("bare /details can open an earlier folded file and never runs control bytes", async () => {
  const state = stream(start, read, { ...ok, output: "previous\x1b[2J" },
    { ...read, toolCallId: "b", input: { path: "second" } }, { ...ok, toolCallId: "b" });
  const output: string[] = [];
  await showToolResult({
    write: text => output.push(text), readLine: async () => undefined, size: () => ({ columns: 80, rows: 24 }),
    choose: async request => {
      assert.match(request.items[0]!.label, /second/);
      assert.match(request.items[1]!.label, /首页.ts/);
      return request.items[1]!.id;
    },
  }, state.toolResults, "");
  assert.match(output.join(""), /previous/);
  assert.doesNotMatch(output.join(""), /one|\x1b/);
});

test("reasoning fragments flow across wire boundaries, and folding never drops interleaved notices", () => {
  const events = [
    { type: "reasoning_start", redacted: false }, { type: "reasoning_delta", text: "核" },
    { type: "reasoning_delta", text: "对版本\n第二行\n第三行\n第四行\n第五行" },
    { type: "warning", code: "provider_notice", message: "provider detail" },
  ] as const;
  const live = stream(start, ...events);
  assert.match(statusFields(live).phase, /思考中/);
  assert.match(draw(live), /核对版本/);
  const done = reduceTuiEvent(live, { type: "reasoning_end" });
  assert.match(draw(done), /折叠 3 行/);
  assert.match(draw(done), /provider detail/);
  assert.doesNotMatch(draw(done), /第五行/);
  const hidden = stream(start, { type: "reasoning_start", redacted: true }, { type: "reasoning_delta", text: "NOT_VISIBLE" });
  assert.doesNotMatch(draw(hidden), /NOT_VISIBLE/);
});

test("partial answers and compaction name their own phase, even before the next tool", () => {
  assert.match(statusFields(stream(start, { type: "message_delta", text: "答" })).phase, /生成回复/);
  const compress = { type: "compact", status: "started", reason: "ctx" } as const;
  assert.match(statusFields(stream(start, compress)).phase, /压缩/);
  assert.doesNotMatch(statusFields(stream(start, compress, { ...compress, status: "failed" })).phase, /压缩/);
});

test("the actual fallback warning identifies both models without promising retries on other errors", () => {
  const warning = { type: "warning", code: "model_fallback",
    message: "Primary model alpha failed transiently; retrying once on beta." } as const;
  assert.match(draw(stream(start, warning)), /alpha.*beta.*重试/);
  assert.doesNotMatch(draw(stream(start, { ...warning, code: "provider_error", message: "connection lost" })), /重试/);
});

test("a finished turn cannot declare a failed workflow successful or leave a stale spinner", () => {
  const failed = stream(start, { type: "workflow_state", version: 1, sessionId: "local", traceId: "r", workflowVersionId: "w",
    state: "completed", outcome: "failure", steps: [] }, end);
  assert.equal(failed.lastStatus, "completed");
  assert.doesNotMatch(statusFields(failed).phase, /已完成/);
  assert.match(statusFields(failed).phase, /检查失败/);
  const abandoned = stream(start, read, { ...end, status: "cancelled" });
  assert.doesNotMatch(draw(abandoned), /进行中|✓/);
  assert.match(draw(abandoned), /未收到结果/);
});

test("a native sandbox rejection retains the machine diagnostic behind a legible, scoped notice", () => {
  const message = "isolation_helper_protection_failed:command failed. Set-Acl : ���SeSecurityPrivilege";
  const state = stream(start, { ...read, name: "run_shell", input: { command: "node verify.mjs" } },
    { ...ok, status: "failed", message, code: "isolation_helper_protection_failed", output: "" });
  const screen = draw(state);
  assert.match(screen, /隔离.*未执行/);
  assert.match(screen, /SeSecurityPrivilege/);
  assert.match(screen, /\/details/);
  assert.doesNotMatch(screen, /�/);
  assert.equal(state.toolResults[0]?.message, message);
});

test("CJK, long commands, diff signs, terminal control characters and NO_COLOR respect every column", () => {
  const state = stream(start, { ...read, name: "run_shell", input: { command: "node " + "脚本".repeat(28) + ".js" } },
    { ...ok, output: "@@ -1 +1 @@\n-旧版\n+新版\u001b[2J" },
    { type: "warning", code: "system_notice", message: "设备\n报告\u001b[0m" });
  for (const width of [18, 35, 80, 124]) {
    const plain = draw(state, width);
    assert.equal(plain, stripAnsi(draw(state, width, colorPaint("truecolor"))));
    assert.ok(plain.split("\n").every(row => displayWidth(row) <= width), plain);
    assert.doesNotMatch(plain, /\x1b/);
    assert.match(plain, /│.*旧版/);
    assert.match(plain, /│.*新版/);
  }
});
