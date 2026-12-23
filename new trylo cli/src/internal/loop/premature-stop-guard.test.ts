import assert from "node:assert/strict";
import { test } from "node:test";
import { decideIterationEnd } from "../domain/iteration.js";
import type { ProviderEvent, ProviderRequest } from "../ports/provider.js";
import { createFakePermission, echoBinding, emptyProfileLoader, toolResult } from "./fakes.js";
import { runTurn } from "./runner.js";
import { detectUnclosedPlanOrTodo } from "./premature-stop-guard.js";
import type { TranscriptItem } from "../protocol/transcript.js";

const BASE_REQ = {
  sessionId: "sess-guard",
  turnId: "turn-guard",
  correlationId: "corr-guard",
  text: "请完成数据清洗并导出汇报文档。",
};

function recoveredEvents(envelopes: Awaited<ReturnType<typeof runTurn>>["envelopes"]) {
  return envelopes.filter(
    e => e.kind === "observation" && e.payload.code === "premature_stop_recovered",
  );
}

function breakerEvents(envelopes: Awaited<ReturnType<typeof runTurn>>["envelopes"]) {
  return envelopes.filter(
    e => e.kind === "observation" && e.payload.code === "premature_stop_breaker_tripped",
  );
}

test("decideIterationEnd remains pure on raw domain observation", () => {
  const decision = decideIterationEnd({
    providerFinished: true,
    unsettledToolInputCount: 0,
    unsettledToolCallCount: 0,
    requiresFollowUp: false,
    budgetVerdict: { kind: "within_budget" },
  });
  assert.deepEqual(decision, { kind: "complete" });
});

test("预告下一步+stop 自动续推：拦截误完成并在后续回合调用工具完成任务", async () => {
  const requests: ProviderRequest[] = [];
  let toolExecCount = 0;

  const ports = {
    tools: {
      snapshot: () => [echoBinding()],
      execute: async () => {
        toolExecCount += 1;
        return toolResult({ checked: true });
      },
      cancel: async () => undefined,
    },
    permission: createFakePermission("approved"),
    profile: emptyProfileLoader(),
    provider: {
      async *stream(input: ProviderRequest): AsyncIterable<ProviderEvent> {
        requests.push(input);
        const turn = requests.length;
        if (turn === 1) {
          yield { type: "text_start", blockId: "b1" };
          yield { type: "text_delta", blockId: "b1", text: "接下来我去检查清洗表中的异常值。" };
          yield { type: "text_end", blockId: "b1" };
          yield { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false };
          return;
        }
        if (turn === 2) {
          yield { type: "tool_call", toolCallId: "tc1", name: "echo", arguments: { step: "inspect" } };
          yield { type: "finish", reason: "tool_calls", rawReason: "tool_calls", requiresFollowUp: true };
          return;
        }
        yield { type: "text_start", blockId: "b3" };
        yield { type: "text_delta", blockId: "b3", text: "已完成异常值核验并导出终版报表，共修复 4 条空值记录。" };
        yield { type: "text_end", blockId: "b3" };
        yield { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false };
      },
    },
  };

  const result = await runTurn(ports, BASE_REQ);
  assert.equal(result.state.terminalReason, "completed");
  assert.equal(toolExecCount, 1);
  assert.equal(requests.length, 3);
  assert.equal(recoveredEvents(result.envelopes).length, 1);
  assert.ok(
    requests[1]!.messages.some(m => m.role === "system" && m.content.includes("immediately invoke the next tool call")),
  );
});

test("未闭环工具失败后停在解释句时触发续推，英语预告同样生效", async () => {
  const requests: ProviderRequest[] = [];
  let attempt = 0;

  const ports = {
    tools: {
      snapshot: () => [echoBinding()],
      execute: async () => {
        attempt += 1;
        if (attempt === 1) {
          return { outcome: "error" as const, code: "eacces_locked", message: "EACCES locked" };
        }
        return toolResult({ saved: true });
      },
      cancel: async () => undefined,
    },
    permission: createFakePermission("approved"),
    profile: emptyProfileLoader(),
    provider: {
      async *stream(input: ProviderRequest): AsyncIterable<ProviderEvent> {
        requests.push(input);
        const turn = requests.length;
        if (turn === 1) {
          yield { type: "tool_call", toolCallId: "tc1", name: "echo", arguments: { step: 1 } };
          yield { type: "finish", reason: "tool_calls", rawReason: "tool_calls", requiresFollowUp: true };
          return;
        }
        if (turn === 2) {
          yield { type: "text_start", blockId: "b2" };
          yield { type: "text_delta", blockId: "b2", text: "Encountered EACCES lock, switching to a temporary filename to retry." };
          yield { type: "text_end", blockId: "b2" };
          yield { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false };
          return;
        }
        if (turn === 3) {
          yield { type: "tool_call", toolCallId: "tc2", name: "echo", arguments: { step: 2 } };
          yield { type: "finish", reason: "tool_calls", rawReason: "tool_calls", requiresFollowUp: true };
          return;
        }
        yield { type: "text_start", blockId: "b4" };
        yield { type: "text_delta", blockId: "b4", text: "All done: saved recovered spreadsheet successfully." };
        yield { type: "text_end", blockId: "b4" };
        yield { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false };
      },
    },
  };

  const result = await runTurn(ports, BASE_REQ);
  assert.equal(result.state.terminalReason, "completed");
  assert.equal(attempt, 2);
  assert.equal(recoveredEvents(result.envelopes).length, 1);
});

test("连续空转达到 maxAutoContinuations=3 上限及重复回复时熔断防死循环", async () => {
  // Subcase A: 4 distinct next-step announcements without tool calls -> caps at 3 continuations (4 iterations)
  const reqsA: ProviderRequest[] = [];
  const resA = await runTurn(
    {
      tools: { snapshot: () => [echoBinding()], execute: async () => toolResult({}), cancel: async () => undefined },
      permission: createFakePermission("approved"),
      profile: emptyProfileLoader(),
      provider: {
        async *stream(input: ProviderRequest): AsyncIterable<ProviderEvent> {
          reqsA.push(input);
          const n = reqsA.length;
          yield { type: "text_start", blockId: `ba${n}` };
          yield { type: "text_delta", blockId: `ba${n}`, text: `接下来我去执行第 ${n} 步验证检查。` };
          yield { type: "text_end", blockId: `ba${n}` };
          yield { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false };
        },
      },
    },
    BASE_REQ,
  );
  assert.equal(resA.state.terminalReason, "failed");
  assert.equal(reqsA.length, 4);
  assert.equal(recoveredEvents(resA.envelopes).length, 3);
  assert.equal(breakerEvents(resA.envelopes).length, 1);
  assert.equal(breakerEvents(resA.envelopes)[0]!.payload.breaker, "max_auto_continuations");

  // Subcase B: identical empty stop text repeated -> trips duplicate_stop breaker immediately on turn 2
  const reqsB: ProviderRequest[] = [];
  const resB = await runTurn(
    {
      tools: { snapshot: () => [echoBinding()], execute: async () => toolResult({}), cancel: async () => undefined },
      permission: createFakePermission("approved"),
      profile: emptyProfileLoader(),
      provider: {
        async *stream(input: ProviderRequest): AsyncIterable<ProviderEvent> {
          reqsB.push(input);
          yield { type: "text_start", blockId: `bb${reqsB.length}` };
          yield { type: "text_delta", blockId: `bb${reqsB.length}`, text: "下一步我将读取明细表确认。" };
          yield { type: "text_end", blockId: `bb${reqsB.length}` };
          yield { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false };
        },
      },
    },
    BASE_REQ,
  );
  assert.equal(resB.state.terminalReason, "failed");
  assert.equal(reqsB.length, 2);
  assert.equal(recoveredEvents(resB.envelopes).length, 1);
  assert.equal(breakerEvents(resB.envelopes).length, 1);
  assert.equal(breakerEvents(resB.envelopes)[0]!.payload.breaker, "duplicate_stop");
});

test("正常交付总结直接完成：即使曾有历史工具或总结短文也不误拦截", async () => {
  const requests: ProviderRequest[] = [];
  const result = await runTurn(
    {
      tools: { snapshot: () => [echoBinding()], execute: async () => toolResult({}), cancel: async () => undefined },
      permission: createFakePermission("approved"),
      profile: emptyProfileLoader(),
      provider: {
        async *stream(input: ProviderRequest): AsyncIterable<ProviderEvent> {
          requests.push(input);
          yield { type: "text_start", blockId: "bf" };
          yield {
            type: "text_delta",
            blockId: "bf",
            text: "已完成全部经营数据核验与 PPTX 输出：\n1. 输出文件：out/board-review.pptx\n2. 关键营收 ¥362.4M 已核对无误。",
          };
          yield { type: "text_end", blockId: "bf" };
          yield { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false };
        },
      },
    },
    BASE_REQ,
  );

  assert.equal(result.state.terminalReason, "completed");
  assert.equal(requests.length, 1);
  assert.equal(recoveredEvents(result.envelopes).length, 0);
});

test("向用户澄清或报告阻塞直接暂停，不触发自动续推", async () => {
  const requests: ProviderRequest[] = [];
  const result = await runTurn(
    {
      tools: { snapshot: () => [echoBinding()], execute: async () => toolResult({}), cancel: async () => undefined },
      permission: createFakePermission("approved"),
      profile: emptyProfileLoader(),
      provider: {
        async *stream(input: ProviderRequest): AsyncIterable<ProviderEvent> {
          requests.push(input);
          yield { type: "text_start", blockId: "bq" };
          yield {
            type: "text_delta",
            blockId: "bq",
            text: "在写入最终财务表前，请确认是否保留已归档的历史渠道明细？",
          };
          yield { type: "text_end", blockId: "bq" };
          yield { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false };
        },
      },
    },
    BASE_REQ,
  );

  assert.equal(result.state.terminalReason, "completed");
  assert.equal(requests.length, 1);
  assert.equal(recoveredEvents(result.envelopes).length, 0);
});

test("a long progress update ending in an immediate build is continued", async () => {
  const requests: ProviderRequest[] = [];
  const result = await runTurn({
    tools: { snapshot: () => [echoBinding()], execute: async () => toolResult({}), cancel: async () => {} },
    permission: createFakePermission("approved"),
    profile: emptyProfileLoader(),
    provider: {
      async *stream(input: ProviderRequest): AsyncIterable<ProviderEvent> {
        requests.push(input);
        yield { type: "text_start", blockId: "answer" };
        yield {
          type: "text_delta", blockId: "answer",
          text: requests.length === 1
            ? "已核对输入表的列名、记录数量与日期。".repeat(24) + "\n接下来我继续构建。"
            : "验证通过，已交付完整文档。",
        };
        yield { type: "text_end", blockId: "answer" };
        yield { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false };
      },
    },
  }, BASE_REQ);
  assert.equal(result.state.terminalReason, "completed");
  assert.equal(requests.length, 2);
  assert.equal(recoveredEvents(result.envelopes).length, 1);
});

test("quoted examples and optional next steps in an answer do not trigger continuation", async () => {
  for (const answer of [
    'A progress message might say:\n```text\n接下来我去检查 XML。\n```',
    "The parser validates well-formed XML. If you want, I'll check the file.",
    "交付总结：已提供 XML 校验示例。下一步建议：在本地运行检查。",
  ]) {
    let requests = 0;
    const result = await runTurn({
      tools: { snapshot: () => [echoBinding()], execute: async () => toolResult({}), cancel: async () => {} },
      permission: createFakePermission("approved"),
      profile: emptyProfileLoader(),
      provider: {
        async *stream(): AsyncIterable<ProviderEvent> {
          requests++;
          yield { type: "text_start", blockId: "answer" };
          yield { type: "text_delta", blockId: "answer", text: answer };
          yield { type: "text_end", blockId: "answer" };
          yield { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false };
        },
      },
    }, { ...BASE_REQ, text: "Explain what an XML validation message looks like." });
    assert.equal(result.state.terminalReason, "completed");
    assert.equal(requests, 1);
  }
});

test("continuation uses confirmed open items and skips failed todo updates", async () => {
  for (const accepted of [true, false]) {
    let requests = 0;
    const result = await runTurn({
      tools: {
        snapshot: () => [{ ...echoBinding(), name: "todo_write" }],
        execute: async () => accepted ? toolResult({}) : { outcome: "error", code: "refused", message: "fixture refusal" },
        cancel: async () => {},
      },
      permission: createFakePermission("approved"),
      profile: emptyProfileLoader(),
      provider: {
        async *stream(): AsyncIterable<ProviderEvent> {
          requests++;
          if (requests === 1) {
            yield { type: "tool_call", toolCallId: "todo", name: "todo_write",
              arguments: { todos: [{ content: "Verify XML", status: "pending" }] } };
            yield { type: "finish", reason: "tool_calls", rawReason: "tool_calls", requiresFollowUp: true };
            return;
          }
          yield { type: "text_start", blockId: "status" };
          yield { type: "text_delta", blockId: "status", text: requests === 2 ? "已完成第一步。" : "需要您提供缺少的源文件。" };
          yield { type: "text_end", blockId: "status" };
          yield { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false };
        },
      },
    }, BASE_REQ);
    assert.equal(requests, accepted ? 3 : 2);
    assert.equal(recoveredEvents(result.envelopes).length, accepted ? 1 : 0);
  }
});

test("confirmed persistent task creation stays open until a successful completion update", () => {
  const transcript: TranscriptItem[] = [
    { sequence: 0, kind: "user", text: "Build the report" },
    { sequence: 1, kind: "tool_call", toolCallId: "create", name: "task_create", arguments: { subject: "Build report", description: "Export and verify" } },
    { sequence: 2, kind: "tool_result", toolCallId: "create", name: "task_create", output: "Task #7 created: Build report", truncated: false, outcome: "succeeded" },
  ];
  assert.equal(detectUnclosedPlanOrTodo(transcript), true);
  const completion: TranscriptItem[] = [
    { sequence: 3, kind: "tool_call", toolCallId: "done", name: "task_update", arguments: { taskId: "7", status: "completed" } },
    { sequence: 4, kind: "tool_result", toolCallId: "done", name: "task_update", output: "Task #7: Build report\nStatus: completed", truncated: false, outcome: "failed" },
  ];
  assert.equal(detectUnclosedPlanOrTodo([...transcript, ...completion]), true);
  assert.equal(detectUnclosedPlanOrTodo([...transcript, ...completion.slice(0, 1), { sequence: 4, kind: "tool_result", toolCallId: "done", name: "task_update", output: "Task #7: Build report\nStatus: completed", truncated: false, outcome: "succeeded" }]), false);
  assert.equal(detectUnclosedPlanOrTodo([...transcript, { sequence: 5, kind: "user", text: "What does XML mean?" }]), false);
});

test("cancellation at the continuation diagnostic prevents another model request", async () => {
  const cancel = new AbortController();
  let requests = 0;
  const result = await runTurn({
    tools: { snapshot: () => [echoBinding()], execute: async () => toolResult({}), cancel: async () => {} },
    permission: createFakePermission("approved"), profile: emptyProfileLoader(),
    provider: { async *stream(): AsyncIterable<ProviderEvent> {
      requests++;
      yield { type: "text_start", blockId: "next" };
      yield { type: "text_delta", blockId: "next", text: "接下来我去检查 XML。" };
      yield { type: "text_end", blockId: "next" };
      yield { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false };
    } },
  }, { ...BASE_REQ, cancelSignal: cancel.signal, onEnvelope: envelope => {
    if (envelope.kind === "observation" && envelope.payload.code === "premature_stop_recovered") cancel.abort();
  } });
  assert.equal(requests, 1);
  assert.equal(result.state.terminalReason, "cancelled");
});


test("a limitation report does not complete a confirmed pending todo", async () => {
  let requests = 0;
  const result = await runTurn({
    tools: {
      snapshot: () => [{ ...echoBinding(), name: "todo_write" }],
      execute: async () => toolResult({}),
      cancel: async () => {},
    },
    permission: createFakePermission("approved"),
    profile: emptyProfileLoader(),
    provider: {
      async *stream(): AsyncIterable<ProviderEvent> {
        requests++;
        if (requests === 1 || requests === 3) {
          yield { type: "tool_call", toolCallId: `todo-${requests}`, name: "todo_write",
            arguments: { todos: [{ content: "Verify XML", status: requests === 1 ? "pending" : "completed" }] } };
          yield { type: "finish", reason: "tool_calls", rawReason: "tool_calls", requiresFollowUp: true };
          return;
        }
        yield { type: "text_start", blockId: "status" };
        yield { type: "text_delta", blockId: "status", text: requests === 2 ? "XML 校验未执行。" : "已完成 XML 校验。" };
        yield { type: "text_end", blockId: "status" };
        yield { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false };
      },
    },
  }, BASE_REQ);
  assert.equal(result.state.terminalReason, "completed");
  assert.equal(requests, 4);
  assert.equal(recoveredEvents(result.envelopes).length, 1);
});


test("Markdown list and emphasis preserve an immediate tool announcement", async t => {
  for (const announcement of [
    "- 接下来我去检查 XML。",
    "**接下来我去检查 XML。**",
    "- **接下来我去检查 XML。**",
  ]) await t.test(announcement, async () => {
    let requests = 0;
    let executions = 0;
    const result = await runTurn({
      tools: { snapshot: () => [echoBinding()], execute: async () => { executions++; return toolResult({}); }, cancel: async () => {} },
      permission: createFakePermission("approved"), profile: emptyProfileLoader(),
      provider: { async *stream(): AsyncIterable<ProviderEvent> {
        requests++;
        if (requests === 2) {
          yield { type: "tool_call", toolCallId: "verify", name: "echo", arguments: {} };
          yield { type: "finish", reason: "tool_calls", rawReason: "tool_calls", requiresFollowUp: true };
          return;
        }
        yield { type: "text_start", blockId: "status" };
        yield { type: "text_delta", blockId: "status", text: requests === 1 ? announcement : "已完成 XML 校验。" };
        yield { type: "text_end", blockId: "status" };
        yield { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false };
      } },
    }, BASE_REQ);
    assert.equal(result.state.terminalReason, "completed");
    assert.equal(requests, 3);
    assert.equal(executions, 1);
    assert.equal(recoveredEvents(result.envelopes).length, 1);
  });
});

test("explicit execution blockers can pause a confirmed pending todo", async t => {
  for (const blocker of [
    "Blocked: missing credentials.",
    "I cannot continue without credentials.",
    "我无法执行后续步骤，服务器拒绝访问。",
  ]) await t.test(blocker, async () => {
    let requests = 0;
    const result = await runTurn({
      tools: { snapshot: () => [{ ...echoBinding(), name: "todo_write" }], execute: async () => toolResult({}), cancel: async () => {} },
      permission: createFakePermission("approved"), profile: emptyProfileLoader(),
      provider: { async *stream(): AsyncIterable<ProviderEvent> {
        requests++;
        if (requests === 1) {
          yield { type: "tool_call", toolCallId: "pending", name: "todo_write", arguments: { todos: [{ content: "Verify XML", status: "pending" }] } };
          yield { type: "finish", reason: "tool_calls", rawReason: "tool_calls", requiresFollowUp: true };
          return;
        }
        yield { type: "text_start", blockId: "status" };
        yield { type: "text_delta", blockId: "status", text: blocker };
        yield { type: "text_end", blockId: "status" };
        yield { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false };
      } },
    }, BASE_REQ);
    assert.equal(result.state.terminalReason, "completed");
    assert.equal(requests, 2);
    assert.equal(recoveredEvents(result.envelopes).length, 0);
  });
});
