import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProviderImageAttachment } from "../../ports/media.js";
import type { ProviderEvent, ProviderMessage } from "../../ports/provider.js";
import { createOpenAiCompatibleProvider } from "./openai-compatible.js";

const QIANWEN_ENDPOINT = "https://maas.qianwenaiapi.com/compatible-mode/v1/chat/completions";
const QIANWEN_MODEL = "qwen3.8-flash";
const IMAGE: ProviderImageAttachment = {
  mediaType: "image/png",
  dataBase64: "iVBORw0KGgo=",
  bytes: 8,
  width: 1,
  height: 1,
  detail: "original",
};

for (const profile of [
  { label: "Qianwen Flash", endpoint: QIANWEN_ENDPOINT, model: QIANWEN_MODEL, originalDetail: "high" },
  { label: "OpenAI", endpoint: "https://api.openai.com/v1/chat/completions", model: "gpt-5.4", originalDetail: "original" },
  { label: "another Qwen host", endpoint: "https://other.example/v1/chat/completions", model: QIANWEN_MODEL, originalDetail: "original" },
  { label: "another Qianwen route", endpoint: QIANWEN_ENDPOINT, model: "another-model", originalDetail: "original" },
] as const) {
  test(`${profile.label} sends compatible image detail with the same bytes from tool history`, async () => {
    const messages: readonly ProviderMessage[] = [
      { role: "assistant", content: "", toolCalls: [
        { toolCallId: "view", name: "view_image", arguments: { path: "scene.png", detail: "original" } },
      ] },
      { role: "tool", toolCallId: "view", content: "Image preview", attachments: [
        IMAGE, { ...IMAGE, detail: "high" },
      ] },
      { role: "user", content: "Analyze this frame." },
    ];
    const before = JSON.stringify(messages);
    const bodies: { messages: { role: string; content: unknown; tool_call_id?: string }[] }[] = [];
    const provider = createOpenAiCompatibleProvider({
      endpoint: profile.endpoint,
      model: profile.model,
      apiKey: "unit-key",
      fetchImpl: async (_url, init) => {
        const serialized = String(init?.body);
        bodies.push(JSON.parse(serialized));
        if (profile.label === "Qianwen Flash" && serialized.includes('"detail":"original"')) {
          return new Response('{"error":{"code":"invalid_parameter"}}', { status: 400 });
        }
        return new Response('data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
      },
    });

    const events: ProviderEvent[] = [];
    for await (const event of provider.stream({ attemptId: "visual-review", model: profile.model, messages, tools: [] },
      new AbortController().signal)) events.push(event);

    assert.equal(bodies.length, 1);
    assert.deepEqual(events.filter(event => event.type === "error"), []);
    assert.ok(events.some(event => event.type === "finish"));
    assert.deepEqual(bodies[0]?.messages[1], {
      role: "tool", tool_call_id: "view", content: [
        { type: "text", text: "Image preview" },
        ...[profile.originalDetail, "high"].map(detail => ({
          type: "image_url",
          image_url: { url: "data:image/png;base64,iVBORw0KGgo=", detail },
        })),
      ],
    });
    assert.equal(bodies[0]?.messages[2]?.content, "Analyze this frame.");
    assert.equal(JSON.stringify(messages), before);
  });
}
