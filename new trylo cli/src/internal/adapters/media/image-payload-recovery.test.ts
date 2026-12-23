import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { ProviderEvent, ProviderMessage, ProviderPort, ProviderRequest } from "../../ports/provider.js";
import type { ImageReference } from "../../protocol/image-reference.js";
import { testScratchPath } from "../../testing/scratch.js";
import { createOpenAiCompatibleProvider } from "../provider/openai-compatible.js";
import { createFakePermission, createFakeTools, emptyProfileLoader } from "../../loop/fakes.js";
import { runTurn } from "../../loop/runner.js";
import { compactionWiring } from "../../surface/cli/compaction-wiring.js";
import { crc32IEEE } from "./image-guard.js";
import { withImageReferences } from "./image-reference-provider.js";

const signal = new AbortController().signal;

const AZURE_GATEWAY_403 = "<html><head><title>403 Forbidden</title></head><body><center><h1>403 Forbidden</h1></center><hr><center>Microsoft-Azure-Application-Gateway/v2</center></body></html>";

/** Build a structurally valid PNG with an exact uncompressed IDAT payload size. */
function syntheticPng(payloadBytes: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (tag: string, data: Buffer): Buffer => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const tagAndData = Buffer.concat([Buffer.from(tag, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32IEEE(tagAndData, 0, tagAndData.length), 0);
    return Buffer.concat([length, tagAndData, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = Buffer.alloc(payloadBytes, 0x42);
  return Buffer.concat([signature, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

async function collect(stream: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

async function writeRef(root: string, name: string, bytes: Buffer): Promise<ImageReference> {
  await writeFile(join(root, name), bytes);
  return {
    path: name,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
    detail: "high",
  };
}

test("withImageReferences recovers from a pre-headers request-too-large error by omitting oldest historical images", async () => {
  const home = await mkdtemp(join(testScratchPath(), "image-payload-recovery-"));
  const root = join(home, "workspace");
  await mkdir(root);

  try {
    const refA = await writeRef(root, "old-1.png", syntheticPng(60_000));
    const refB = await writeRef(root, "old-2.png", syntheticPng(60_000));
    const refC = await writeRef(root, "recent.png", syntheticPng(60_000));

    const received: ProviderRequest[] = [];
    const transport: ProviderPort = {
      async *stream(request) {
        received.push(request);
        const attachmentCount = request.messages.reduce((sum, message) => sum + (message.attachments?.length ?? 0), 0);
        if (attachmentCount > 1) {
          yield {
            type: "error",
            class: "invalid_request",
            retryable: false,
            phase: "before_headers",
            message: "request too large (gateway_http_403)",
          };
          return;
        }
        yield { type: "stream_start", providerId: "openai-compatible", model: request.model, warnings: [] };
        yield { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false };
      },
    };

    const provider = withImageReferences(transport, root);
    const messages: ProviderMessage[] = [
      { role: "user", content: "Images returned by the preceding tools.", imageReferences: [refA] },
      { role: "assistant", content: "Analyzed old-1." },
      { role: "user", content: "Images returned by the preceding tools.", imageReferences: [refB, refC] },
      { role: "assistant", content: "Analyzed old-2 and recent." },
      { role: "user", content: "Continue writing the deck." },
    ];

    const first = await collect(provider.stream({ attemptId: "a1", model: "GLM-5.3-Flash", tools: [], messages }, signal));
    assert.ok(first.some(event => event.type === "finish"), "recovery should complete the stream after dropping oldest images");
    assert.equal(first.some(event => event.type === "error"), false);
    assert.ok(received.length >= 2, "initial oversized attempt then reduced retry");

    const accepted = received.at(-1)!;
    assert.equal(accepted.messages[0]?.attachments, undefined, "oldest historical image must be omitted");
    assert.match(accepted.messages[0]?.content ?? "", /historical_image_omitted_payload_limit/);
    assert.equal(accepted.messages[2]?.attachments?.length, 1, "newest historical image that fits should be retained");
    assert.equal(accepted.messages[2]?.attachments?.[0]?.bytes, refC.bytes);

    // Subsequent iteration on the same provider reuses the learned payload ceiling.
    const beforeCount = received.length;
    const second = await collect(provider.stream({ attemptId: "a2", model: "GLM-5.3-Flash", tools: [], messages }, signal));
    assert.ok(second.some(event => event.type === "finish"));
    assert.equal(received.length, beforeCount + 1, "learned ceiling should avoid repeating the oversized attempt");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("withImageReferences never silently drops a current-turn image on request-too-large", async () => {
  const home = await mkdtemp(join(testScratchPath(), "image-current-strict-"));
  const root = join(home, "workspace");
  await mkdir(root);

  try {
    const currentRef = await writeRef(root, "current.png", syntheticPng(60_000));
    let calls = 0;
    const transport: ProviderPort = {
      async *stream() {
        calls += 1;
        yield {
          type: "error",
          class: "invalid_request",
          retryable: false,
          phase: "before_headers",
          message: "request too large",
        };
      },
    };
    const provider = withImageReferences(transport, root);
    const events = await collect(provider.stream({
      attemptId: "current-only",
      model: "GLM-5.3-Flash",
      tools: [],
      messages: [{ role: "user", content: "Inspect this current screenshot.", imageReferences: [currentRef] }],
    }, signal));

    assert.equal(calls, 1, "current-turn image must never be dropped or retried without it");
    assert.ok(events.some(event => event.type === "error" && event.message === "request too large"));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("withImageReferences proactively trims oldest historical images under AMD Radeon Cloud's 5 MiB gateway limit", async () => {
  const home = await mkdtemp(join(testScratchPath(), "image-amd-proactive-"));
  const root = join(home, "workspace");
  await mkdir(root);

  try {
    // 4 historical PNGs (~1.1 MB raw -> ~1.47 MB base64 each; ~5.87 MB total).
    const refs = [
      await writeRef(root, "img-1.png", syntheticPng(1_100_000)),
      await writeRef(root, "img-2.png", syntheticPng(1_100_000)),
      await writeRef(root, "img-3.png", syntheticPng(1_100_000)),
      await writeRef(root, "img-4.png", syntheticPng(1_100_000)),
    ];

    const sentBytes: number[] = [];
    const provider = withImageReferences(
      createOpenAiCompatibleProvider({
        endpoint: "https://developer.amd.com.cn/radeon/api/v1/chat/completions",
        model: "GLM-5.3-Flash",
        apiKey: "fixture-key",
        fetchImpl: async (_url, init) => {
          const bytes = Buffer.byteLength(String(init?.body ?? ""), "utf8");
          sentBytes.push(bytes);
          if (bytes > 5 * 1024 * 1024) {
            return new Response(AZURE_GATEWAY_403, {
              status: 403,
              headers: { "content-type": "text/html", server: "Microsoft-Azure-Application-Gateway/v2" },
            });
          }
          return new Response('data: {"choices":[{"delta":{"content":"Recovered on attempt 1."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
        },
      }),
      root,
      undefined,
      { endpoint: "https://developer.amd.com.cn/radeon/api/v1/chat/completions" },
    );

    const events = await collect(provider.stream({
      attemptId: "amd-first-try",
      model: "GLM-5.3-Flash",
      tools: [],
      messages: [
        { role: "user", content: "Images returned by the preceding tools.", imageReferences: [refs[0]!, refs[1]!] },
        { role: "assistant", content: "Reviewed first batch." },
        { role: "user", content: "Images returned by the preceding tools.", imageReferences: [refs[2]!, refs[3]!] },
        { role: "assistant", content: "Reviewed second batch." },
        { role: "user", content: "Continue." },
      ],
    }, signal));

    assert.equal(sentBytes.length, 1, "proactive AMD ceiling avoids hitting 403 on the first attempt");
    assert.ok(sentBytes[0]! < 5 * 1024 * 1024, "serialized wire body stays under Azure App Gateway 5 MiB limit");
    assert.ok(events.some(event => event.type === "finish"));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("single-request policy disables automatic payload retries", async () => {
  const home = await mkdtemp(join(testScratchPath(), "image-single-request-"));
  const root = join(home, "workspace");
  await mkdir(root);

  try {
    const ref = await writeRef(root, "old.png", syntheticPng(60_000));
    let calls = 0;
    const provider = withImageReferences(
      {
        async *stream() {
          calls += 1;
          yield {
            type: "error",
            class: "invalid_request",
            retryable: false,
            phase: "before_headers",
            message: "request too large",
          };
        },
      },
      root,
      undefined,
      { allowPayloadRetry: false },
    );

    const events = await collect(provider.stream({
      attemptId: "single",
      model: "GLM-5.3-Flash",
      tools: [],
      messages: [
        { role: "user", content: "Images returned by the preceding tools.", imageReferences: [ref] },
        { role: "user", content: "Continue." },
      ],
    }, signal));

    assert.equal(calls, 1);
    assert.ok(events.some(event => event.type === "error" && event.message === "request too large"));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("runTurn recovers end-to-end when an unknown gateway rejects a multi-image request with HTML 403", async () => {
  const home = await mkdtemp(join(testScratchPath(), "image-e2e-turn-"));
  const root = join(home, "workspace");
  await mkdir(root);

  try {
    const ref1 = await writeRef(root, "shot-1.png", syntheticPng(600_000));
    const ref2 = await writeRef(root, "shot-2.png", syntheticPng(600_000));
    const sentBytes: number[] = [];
    const provider = withImageReferences(
      createOpenAiCompatibleProvider({
        endpoint: "https://unknown-proxy.invalid/v1/chat/completions",
        model: "GLM-5.3-Flash",
        apiKey: "fixture-key",
        fetchImpl: async (_url, init) => {
          const bytes = Buffer.byteLength(String(init?.body ?? ""), "utf8");
          sentBytes.push(bytes);
          if (bytes > 1_200_000) {
            return new Response(AZURE_GATEWAY_403, {
              status: 403,
              headers: { "content-type": "text/html", server: "Microsoft-Azure-Application-Gateway/v2" },
            });
          }
          return new Response('data: {"choices":[{"delta":{"content":"Task resumed cleanly."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
        },
      }),
      root,
    );

    const result = await runTurn({
      provider,
      profile: emptyProfileLoader(),
      tools: createFakeTools([]),
      permission: createFakePermission("approved"),
      compaction: compactionWiring({ nowMs: 0, summarize: () => "SUMMARY" }),
    }, {
      sessionId: "s-img",
      turnId: "t-img",
      correlationId: "c-img",
      text: "Continue.",
      model: "GLM-5.3-Flash",
      budget: { maxIterations: 4, contextTokenLimit: 200_000 },
      resumedTranscript: [
        { kind: "user", sequence: 0, text: "Inspect shots." },
        { kind: "tool_call", sequence: 1, toolCallId: "c1", name: "view_image", arguments: { path: "shot-1.png" } },
        { kind: "tool_result", sequence: 2, toolCallId: "c1", name: "view_image", output: "ok", outcome: "succeeded", truncated: false, images: [ref1, ref2] },
        { kind: "assistant_text", sequence: 3, blockId: "a1", text: "Inspected both shots." },
      ],
    });

    assert.equal(result.state.terminalReason, "completed");
    assert.equal(sentBytes.length, 2, "first oversized request hits gateway 403, reduced retry succeeds");
    assert.ok(sentBytes[0]! > 1_200_000);
    assert.ok(sentBytes[1]! <= 1_200_000);
    assert.equal(result.compactions.length, 0, "dropping historical images preserves text context without forced compaction");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the newest tool-result image batch is budgeted: an oversized older image is omitted before the AMD gateway", async () => {
  const home = await mkdtemp(join(testScratchPath(), "image-tool-batch-amd-"));
  const root = join(home, "workspace");
  await mkdir(root);

  try {
    // Same shape as the stuck desktop turn: one tool-result batch carrying a
    // 2.9 MB slide and a 0.85 MB slide; the batch is the newest message.
    const older = await writeRef(root, "slide-01.png", syntheticPng(2_900_000));
    const newer = await writeRef(root, "slide-05.png", syntheticPng(850_000));
    const sent: string[] = [];
    const endpoint = "https://developer.amd.com.cn/radeon/api/v1/chat/completions";
    const provider = withImageReferences(
      createOpenAiCompatibleProvider({
        endpoint,
        model: "GLM-5.3-Flash",
        apiKey: "fixture-key",
        fetchImpl: async (_url, init) => {
          sent.push(String(init?.body ?? ""));
          return new Response('data: {"choices":[{"delta":{"content":"Reviewed."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
        },
      }),
      root,
      undefined,
      { endpoint },
    );

    const events = await collect(provider.stream({
      attemptId: "tool-batch",
      model: "GLM-5.3-Flash",
      tools: [],
      messages: [
        { role: "user", content: "Inspect the rendered slides." },
        { role: "assistant", content: "Rendered the slides." },
        { role: "tool", content: "view_image ok", toolCallId: "c1" },
        { role: "user", content: "Images returned by the preceding tools.", imageReferences: [older, newer], toolResultImages: true },
      ],
    }, signal));

    assert.equal(sent.length, 1, "the newest tool batch must be planned, not sent blind to the 5 MiB gateway");
    assert.ok(Buffer.byteLength(sent[0]!, "utf8") < 5 * 1024 * 1024);
    assert.ok(events.some(event => event.type === "finish"));
    const body = JSON.parse(sent[0]!) as { messages: Array<{ role: string; content: unknown }> };
    const last = body.messages.at(-1)!;
    const parts = last.content as Array<{ type: string; text?: string; image_url?: { url: string } }>;

    assert.equal(parts.filter(part => part.type === "image_url").length, 1, "only the newest slide fits the payload budget");
    assert.match(parts[0]?.text ?? "", /historical_image_omitted_payload_limit/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a single 2.9 MB slide still fits the AMD payload budget beside a text-heavy transcript", async () => {
  const home = await mkdtemp(join(testScratchPath(), "image-large-slide-amd-"));
  const root = join(home, "workspace");
  await mkdir(root);

  try {
    const slide = await writeRef(root, "slide-01.png", syntheticPng(2_900_000));
    const sent: string[] = [];
    const endpoint = "https://developer.amd.com.cn/radeon/api/v1/chat/completions";
    const provider = withImageReferences(
      createOpenAiCompatibleProvider({
        endpoint,
        model: "GLM-5.3-Flash",
        apiKey: "fixture-key",
        fetchImpl: async (_url, init) => {
          sent.push(String(init?.body ?? ""));
          return new Response('data: {"choices":[{"delta":{"content":"Looked at slide 1."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
        },
      }),
      root,
      undefined,
      { endpoint },
    );

    const events = await collect(provider.stream({
      attemptId: "single-large-slide",
      model: "GLM-5.3-Flash",
      tools: [],
      messages: [
        { role: "user", content: "Inspect the rendered slide." },
        { role: "assistant", content: "Rendering finished." },
        { role: "tool", toolCallId: "c0", content: "x".repeat(350_000) },
        { role: "user", content: "Images returned by the preceding tools.", imageReferences: [slide], toolResultImages: true },
      ],
    }, signal));

    assert.equal(sent.length, 1);
    assert.ok(Buffer.byteLength(sent[0]!, "utf8") < 5 * 1024 * 1024);
    assert.ok(events.some(event => event.type === "finish"));
    const body = JSON.parse(sent[0]!) as { messages: Array<{ content: unknown }> };
    const parts = body.messages.at(-1)!.content as Array<{ type: string; text?: string }>;
    assert.equal(parts.filter(part => part.type === "image_url").length, 1, "the 2.9 MB slide is attached instead of omitted");
    assert.doesNotMatch(parts[0]?.text ?? "", /historical_image_omitted_payload_limit/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a JSON request-too-large payload rejection retries the newest tool batch with fewer images", async () => {
  const home = await mkdtemp(join(testScratchPath(), "image-tool-batch-json413-"));
  const root = join(home, "workspace");
  await mkdir(root);

  try {
    const older = await writeRef(root, "slide-01.png", syntheticPng(600_000));
    const newer = await writeRef(root, "slide-05.png", syntheticPng(600_000));
    const sentBytes: number[] = [];
    const provider = withImageReferences(
      createOpenAiCompatibleProvider({
        endpoint: "https://unknown-proxy.invalid/v1/chat/completions",
        model: "GLM-5.3-Flash",
        apiKey: "fixture-key",
        fetchImpl: async (_url, init) => {
          const bytes = Buffer.byteLength(String(init?.body ?? ""), "utf8");
          sentBytes.push(bytes);
          if (bytes > 1_200_000) {
            return new Response(JSON.stringify({ error: { message: "request too large" } }), {
              status: 413,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response('data: {"choices":[{"delta":{"content":"Reviewed."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
        },
      }),
      root,
    );

    const events = await collect(provider.stream({
      attemptId: "tool-batch-json413",
      model: "GLM-5.3-Flash",
      tools: [],
      messages: [
        { role: "user", content: "Inspect the rendered slides." },
        { role: "assistant", content: "Rendered the slides." },
        { role: "user", content: "Images returned by the preceding tools.", imageReferences: [older, newer], toolResultImages: true },
      ],
    }, signal));

    assert.equal(sentBytes.length, 2, "JSON payload rejection must retry without the older image");
    assert.ok(sentBytes[0]! > 1_200_000);
    assert.ok(sentBytes[1]! <= 1_200_000);
    assert.ok(events.some(event => event.type === "finish"));
    assert.equal(events.some(event => event.type === "error"), false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a gateway rejecting the newest tool-result image batch retries with fewer images instead of forcing compaction", async () => {
  const home = await mkdtemp(join(testScratchPath(), "image-tool-batch-reactive-"));
  const root = join(home, "workspace");
  await mkdir(root);

  try {
    const older = await writeRef(root, "slide-01.png", syntheticPng(600_000));
    const newer = await writeRef(root, "slide-05.png", syntheticPng(600_000));
    const sentBytes: number[] = [];
    const provider = withImageReferences(
      createOpenAiCompatibleProvider({
        endpoint: "https://unknown-proxy.invalid/v1/chat/completions",
        model: "GLM-5.3-Flash",
        apiKey: "fixture-key",
        fetchImpl: async (_url, init) => {
          const bytes = Buffer.byteLength(String(init?.body ?? ""), "utf8");
          sentBytes.push(bytes);
          if (bytes > 1_200_000) {
            return new Response(AZURE_GATEWAY_403, {
              status: 403,
              headers: { "content-type": "text/html", server: "Microsoft-Azure-Application-Gateway/v2" },
            });
          }
          return new Response('data: {"choices":[{"delta":{"content":"Reviewed."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
        },
      }),
      root,
    );

    const events = await collect(provider.stream({
      attemptId: "tool-batch-reactive",
      model: "GLM-5.3-Flash",
      tools: [],
      messages: [
        { role: "user", content: "Inspect the rendered slides." },
        { role: "assistant", content: "Rendered the slides." },
        { role: "user", content: "Images returned by the preceding tools.", imageReferences: [older, newer], toolResultImages: true },
      ],
    }, signal));

    assert.equal(sentBytes.length, 2, "the oversized newest tool batch is retried with one image omitted");
    assert.ok(sentBytes[0]! > 1_200_000);
    assert.ok(sentBytes[1]! <= 1_200_000);
    assert.ok(events.some(event => event.type === "finish"));
    assert.equal(events.some(event => event.type === "error"), false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
