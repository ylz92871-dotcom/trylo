import assert from "node:assert/strict";
import test from "node:test";
import { createToolGapRuntime, instruction } from "./awareness-runtime.js";
import type { ToolExecutionFact } from "../domain/awareness/opportunity.js";

const toolNames = ["convert", "normalize"], turnId = "current";
const first: ToolExecutionFact = { tool: "convert", toolCallId: "first", versionId: "version:a",
  execution: "tool_error", inputHash: "a".repeat(64), outputHash: "b".repeat(64) };

function currentTurn() {
  const { port } = createToolGapRuntime({ now: () => 0, warn: assert.fail, ledger: { tail: async () => [], append: async () => {} } });
  return async (beat: number, fact: ToolExecutionFact, code?: string, fingerprint = "a".repeat(16)) => {
    await port.observe({ turnId, beat, executions: [fact], toolNames,
      failures: code === undefined ? [] : [{ tool: fact.tool, code, fingerprint }] });
    return (await port.requestPrompt({ turnId, beat: beat + 1, toolNames }))?.content;
  };
}

test("first settled failure suggests a different approach, a repeated failure escalates and a return clears it", async () => {
  const next = currentTurn();
  const prompt = await next(1, first, "candidate_tool_error");
  assert.match(prompt ?? "", /替代/);
  assert.ok(prompt?.endsWith(instruction()), "preserve the reporting fence");
  const retry = await next(2, { ...first, toolCallId: "again" }, "candidate_tool_error");
  assert.match(retry ?? "", /相同输入/);
  assert.match(retry ?? "", /相同错误信息/);
  assert.equal(await next(3, { ...first, toolCallId: "ok", tool: "normalize", execution: "returned" }), instruction());
});

test("different error text or a changed binding is a fresh diagnosis, even for identical arguments", async () => {
  for (const update of [{ outputHash: "c".repeat(64) }, { versionId: "version:b" }]) {
    const next = currentTurn();
    await next(1, first, "candidate_tool_error");
    const message = await next(2, { ...first, ...update, toolCallId: "second" }, "candidate_tool_error");
    assert.match(message ?? "", /替代/);
    assert.doesNotMatch(message ?? "", /相同输入|连续出错/);
  }
});

test("missing diagnostic or version evidence is insufficient for a repeated error", async () => {
  const partial: ToolExecutionFact = { tool: first.tool, toolCallId: "one", execution: "tool_error", inputHash: "a".repeat(64) };
  for (const fact of [{ ...partial, versionId: "version:a" }, { ...partial, outputHash: "b".repeat(64) }]) {
    const next = currentTurn();
    await next(1, fact, "candidate_tool_error");
    const message = await next(2, { ...fact, toolCallId: "second" }, "candidate_tool_error");
    assert.match(message ?? "", /替代/);
    assert.doesNotMatch(message ?? "", /相同输入|连续出错/);
  }
});

test("replaying a settled call cannot extend a recovery prompt to another beat", async () => {
  const next = currentTurn();
  assert.match(await next(1, first, "candidate_tool_error") ?? "", /替代/);
  assert.doesNotMatch(await next(2, first, "candidate_tool_error") ?? "", /替代|重复写入/);
});

test("argument errors ask for correction without blaming the implementation or suggesting a bypass", async () => {
  const prompt = await currentTurn()(1, first, "invalid_arguments");
  assert.match(prompt ?? "", /参数/);
  assert.doesNotMatch(prompt ?? "", /替代/);
});

test("a denial or argument error before a real failure cannot count as a repeated implementation failure", async () => {
  for (const code of ["policy_denied", "invalid_arguments"]) {
    const next = currentTurn();
    await next(1, first, code);
    const prompt = await next(2, { ...first, toolCallId: "new-attempt" }, "candidate_tool_error");
    assert.match(prompt ?? "", /替代/);
    assert.doesNotMatch(prompt ?? "", /相同输入/);
  }
});

test("an actual failure is distinguishable from denial, unknown, stale observations and an ambiguous batch", async () => {
  for (const code of ["policy_denied", "approval_required", "approval_transport_error", "candidate_execution_unavailable"]) {
    assert.equal(await currentTurn()(1, first, code), instruction());
  }

  for (const execution of ["unavailable", "cancelled", "timeout", "returned"] as const) {
    assert.equal(await currentTurn()(1, { ...first, execution }, "candidate_tool_error"), instruction());
  }

  assert.equal(await currentTurn()(1, first, "candidate_tool_error", "b".repeat(16)), instruction());
  const { port } = createToolGapRuntime({ now: () => 0, warn: assert.fail, ledger: { tail: async () => [], append: async () => {} } });
  await port.observe({ turnId, beat: 1, toolNames, executions: [first, { ...first, toolCallId: "other" }],
    failures: ["candidate_tool_error", "policy_denied"].map(code => ({ tool: first.tool, code, fingerprint: "a".repeat(16) })) });
  assert.equal((await port.requestPrompt({ turnId, beat: 2, toolNames }))?.content, instruction());
});

test("a prior accepted opportunity does not disable a new recovery cue or reopen the reporting channel", async () => {
  const runtime = createToolGapRuntime({ now: () => 0, warn: message => assert.match(message, /tool learning: proposal/),
    ledger: { tail: async () => [], append: async () => {} } });
  await runtime.port.observe({ turnId, beat: 1, toolNames, failures: [], executions: [{ ...first, execution: "returned" }] });
  const accepted = await runtime.reportOpportunity({ turnId, reportId: "initial", source: "model", report: {
    kind: "opportunity", tool: first.tool, toolCallIds: [first.toolCallId], need: "Validate a complete batch",
    reason: "Results need manual validation", existingCapability: "insufficient" } });
  assert.equal(accepted.kind, "accepted");
  await runtime.port.observe({ turnId, beat: 2, toolNames, executions: [{ ...first, toolCallId: "failed" }],
    failures: [{ tool: first.tool, fingerprint: "a".repeat(16), code: "candidate_tool_error" }] });
  assert.equal(runtime.port.intentOn(turnId, 3), false);
  const message = await runtime.port.requestPrompt({ turnId, beat: 3, toolNames });
  assert.match(message?.content ?? "", /替代/);
  assert.doesNotMatch(message?.content ?? "", /trylo-tool-gap/);
});
