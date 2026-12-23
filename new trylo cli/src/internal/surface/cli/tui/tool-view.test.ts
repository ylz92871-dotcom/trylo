import assert from "node:assert/strict";
import { test } from "node:test";
import type { CliStreamEvent } from "../../../protocol/cli-stream.js";
import { renderTurnBody } from "./frame.js";
import { emptyTuiState, reduceTuiEvent } from "./state.js";
import { findToolResult } from "./tool-result-details.js";

function transcript(...events: CliStreamEvent[]) {
  const initial = emptyTuiState({
    sessionId: "test", providerId: "fixture", model: "default",
    maxIterations: undefined, contextTokenLimit: undefined,
  });
  return events.reduce((state, event) => reduceTuiEvent(state, event), initial);
}

const read = { type: "tool_use", toolCallId: "call-first", name: "read_file", input: { path: "src/入口.ts" } } as const;
const result = { type: "tool_result", toolCallId: "call-first", status: "succeeded", output: "", truncated: false } as const;

test("a read settles in one row and is still identifiable after the request scrolls away", () => {
  const pending = renderTurnBody(transcript(read), 0, 80, false);
  assert.match(pending, /读取.*src\/入口\.ts/);
  assert.doesNotMatch(pending, /完成|成功/);

  const state = transcript(read, { ...result, durationMs: 17, output: "export {}" });
  const live = renderTurnBody(state, 0, 80, false);
  const afterScroll = renderTurnBody(state, 1, 80, false);
  assert.equal((live.match(/入口\.ts/g) ?? []).length, 1);
  for (const text of [live, afterScroll]) {
    assert.match(text, /完成.*读取.*入口\.ts.*17ms/);
    assert.match(text, /export \{\}/);
    assert.doesNotMatch(text, /call-first/);
  }
});

test("concurrent reads identify the target of each outcome and leave details intact", () => {
  const state = transcript(
    read,
    { ...read, toolCallId: "call-next", input: { path: "src/另一个.ts" } },
    { ...result, status: "failed", code: "permission_denied", message: "permission_denied: policy" },
    { ...result, toolCallId: "call-next", output: "partial", truncated: true },
  );
  const text = renderTurnBody(state, 0, 80, false);
  assert.match(text, /拒绝.*读取.*入口\.ts/);
  assert.match(text, /permission_denied: policy/);
  assert.match(text, /完成.*读取.*另一个\.ts.*截断/);
  assert.match(text, /partial/);
  assert.doesNotMatch(text, /完成.*入口\.ts|拒绝.*另一个\.ts/);
  assert.equal(findToolResult(state.toolResults, "call-first")?.status, "failed");
  assert.equal(findToolResult(state.toolResults, "last")?.truncated, true);
});

test("cancellation, failure and unknown outcomes are distinct even without colour", () => {
  for (const [status, label] of [["cancelled", "取消"], ["failed", "失败"], ["unknown", "结果未知"], ["future_status", "future_status"]] as const) {
    const state = transcript({ ...result, name: "custom_check", status });
    const text = renderTurnBody(state, 0, 80, false);
    assert.ok(text.includes(label), text);
    assert.match(text, /custom_check/);
    assert.doesNotMatch(text, /完成|成功|✓/);
    assert.equal(state.toolResults[0]?.name, "custom_check");
  }
});

test("a journal succeeded event opens the question panel and preserves its request id", () => {
  const state = transcript({
    type: "tool_use", toolCallId: "q", name: "request_user_input_async",
    input: { questions: [{ id: "color", header: "颜色", question: "你想用哪种颜色？" }] },
  }, { ...result, toolCallId: "q", output: "question request ask-3 recorded:" });
  assert.equal(state.waiting?.kind, "question");
  if (state.waiting?.kind === "question") assert.equal(state.waiting.requestId, "ask-3");
  assert.match(renderTurnBody(state, 0, 80, false), /你想用哪种颜色/);
});

test("long paths keep the file name that distinguishes similar calls", () => {
  const path = "src/" + "共享目录/".repeat(18) + "入口.ts";
  const state = transcript({ ...read, input: { path } }, result);
  const text = renderTurnBody(state, 0, 80, false);
  assert.match(text, /src\//);
  assert.match(text, /入口\.ts/);
});

test("the full plan stays in the transcript before the approval prompt", () => {
  const plan = Array.from({ length: 20 }, (_, index) => `${index + 1}. 检查文件`).join("\n");
  const state = transcript(
    { ...read, name: "exit_plan_mode", input: { plan } },
    { ...result, status: "success", output: "plan submitted" },
  );
  const text = renderTurnBody(state, 0, 80, false);
  assert.match(text, /20\. 检查文件/);
  assert.ok(text.indexOf("20. 检查文件") < text.indexOf("批准前"));
  assert.equal(findToolResult(state.toolResults, "last")?.output, "plan submitted");
});
