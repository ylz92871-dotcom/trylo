import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProviderEvent } from "../../ports/provider.js";
import { createOpenAiCompatibleProvider } from "./openai-compatible.js";

const frame = (delta: object, finish_reason: string | null = null): string =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`;
const encode = (value: string): Uint8Array => new TextEncoder().encode(value);

async function collect(fetchImpl: typeof fetch, signal = new AbortController().signal): Promise<ProviderEvent[]> {
  const provider = createOpenAiCompatibleProvider({
    endpoint: "https://fixture.invalid/chat/completions", model: "fixture", apiKey: "fixture",
    fetchImpl, sleep: async () => {},
  });
  const events: ProviderEvent[] = [];
  for await (const event of provider.stream({ attemptId: "wire", model: "fixture", messages: [], tools: [] }, signal)) {
    events.push(event);
  }
  return events;
}

test("a body that disconnects before the first bytes retries without exposing an extra stream", async () => {
  let requests = 0;
  const events = await collect(async () => {
    requests++;
    if (requests === 1) return new Response(new ReadableStream({ start: controller => controller.error(new Error("disconnect")) }));
    return new Response(frame({ content: "recovered" }, "stop"));
  });
  assert.equal(requests, 2);
  assert.equal(events.filter(event => event.type === "stream_start").length, 1);
  assert.equal(events.at(-1)?.type, "finish");
});

test("a disconnect after output does not retry and reports interruption", async () => {
  let requests = 0;
  const events = await collect(async () => {
    requests++;
    let sent = false;
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(encode(frame({ content: "partial" })));
          return;
        }
        controller.error(new Error("disconnect"));
      },
    }, { highWaterMark: 0 }));
  });
  assert.equal(requests, 1);
  assert.ok(events.some(event => event.type === "text_delta" && event.text === "partial"));
  assert.deepEqual(events.at(-1), { type: "error", class: "network", retryable: false, phase: "after_stream_started", message: "stream_interrupted" });
});

test("EOF with an empty finish reason never emits an assembled tool call", async () => {
  const events = await collect(async () => new Response(frame({
    tool_calls: [{ index: 0, id: "side-effect", function: { name: "write", arguments: "{}" } }],
  }, "")));
  assert.ok(!events.some(event => event.type === "tool_call" || event.type === "finish"));
  assert.deepEqual(events.at(-1), {
    type: "error", class: "protocol", retryable: false, phase: "after_stream_started", message: "stream_missing_finish_reason",
  });
});

test("interleaved tools keep their index, late identity, and invalid arguments separated", async () => {
  const events = await collect(async () => new Response(
    frame({ reasoning_content: "推理内容", tool_calls: [
      { index: 2, id: "dirty", function: { name: "write", arguments: "{} trailing" } },
      { index: 1, id: "truncated", function: { name: "write", arguments: '{"value":' } },
      { index: 0, function: { arguments: '{"value":' } },
    ] }) +
    frame({ tool_calls: [{ index: 0, id: "good", function: { name: "write", arguments: '1}' } }] }, "tool_calls"),
  ));
  assert.deepEqual(events.filter(event => event.type === "tool_call"), [
    { type: "tool_call", toolCallId: "good", name: "write", arguments: { value: 1 } },
  ]);
  assert.deepEqual(events.filter(event => event.type === "tool_call_invalid").map(event => event.toolCallId), ["truncated", "dirty"]);
  assert.equal(events.filter(event => event.type === "reasoning_delta").map(event => event.text).join(""), "推理内容");
});

test("native reasoning from a declared compatible endpoint is preserved for its next request", async () => {
  const sent: Array<{ messages: Array<{ role: string; reasoning_content?: string }> }> = [];
  const provider = createOpenAiCompatibleProvider({
    endpoint: "https://fixture.invalid/chat/completions", model: "fixture", apiKey: "fixture",
    preserveNativeReasoning: true,
    fetchImpl: async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(frame({ reasoning_content: "私有推理" }) + frame({ content: "answer" }, "stop"));
    },
  });
  const first = {
    attemptId: "wire", model: "fixture", messages: [{ role: "user" as const, content: "question" }],
    tools: [], continuationScope: "fixture-turn",
  };
  const signal = new AbortController().signal;
  for await (const event of provider.stream(first, signal)) void event;
  for await (const event of provider.stream({
    ...first, messages: [...first.messages, { role: "assistant", content: "answer" }, { role: "user", content: "follow-up" }],
  }, signal)) void event;
  assert.equal(sent[1]?.messages.find(message => message.role === "assistant")?.reasoning_content, "私有推理");
  assert.ok(sent[1]?.messages.filter(message => message.role === "user").every(message => message.reasoning_content === undefined));
});
