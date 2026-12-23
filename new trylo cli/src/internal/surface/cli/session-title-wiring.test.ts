import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadSessionMeta } from "../../adapters/session-store/session-meta.js";
import type { CliContext } from "./context.js";
import { isRunFailure, prepareRun, runOneTurn } from "./run-command.js";
import { sessionsDir } from "./session-paths.js";

type ChatRequest = { messages: { role: string; content: string }[] };

function isTitleRequest(body: ChatRequest): boolean {
  return body.messages.some((message) => message.role === "system" && message.content.includes("trylo session titler"));
}

function sse(text: string): string {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
}

async function harness(t: test.TestContext): Promise<{
  ctx: CliContext;
  requests: ChatRequest[];
  events: () => ReadonlyArray<Record<string, unknown>>;
  sink: { stdout: (text: string) => void; stderr: (text: string) => void };
  endpoint: string;
}> {
  const root = mkdtempSync(join(tmpdir(), "trylo-title-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const requests: ChatRequest[] = [];
  let output = "";
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += String(chunk);
    const body = JSON.parse(raw) as ChatRequest;
    requests.push(body);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    if (isTitleRequest(body)) {
      // Slower than the main reply on purpose: the stream must still see the
      // title before `run_result` closes the turn.
      await new Promise(resolve => setTimeout(resolve, 30));
      response.end(sse("《整理会话标题》"));
      return;
    }
    response.end(sse("done"));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  let id = 0;
  const ctx: CliContext = {
    cwd: root, homeDir: root, env: { TRYLO_HOME: join(root, "profile"), TRYLO_API_KEY: "unit-credential" },
    platform: "win32", nodeVersion: "v24", stdinIsTty: false,
    readFile: file => { try { return readFileSync(file, "utf8"); } catch { return undefined; } },
    isDirectory: file => statSync(file).isDirectory(), readDir: () => [], writeFile: () => false,
    readStdin: async () => "", readLine: async () => undefined, readSecret: async () => undefined,
    stdout: () => {}, stderr: () => {}, now: () => 0, newId: prefix => `${prefix}-${++id}`,
  };
  const sink = {
    stdout: (text: string) => { output += text; },
    stderr: () => {},
  };
  return {
    ctx, requests, sink,
    endpoint: `http://127.0.0.1:${address.port}/chat/completions`,
    events: () => output.split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>),
  };
}

test("--session-title summarizes the first prompt before run_result and persists the title", async (t) => {
  const h = await harness(t);
  const scaffold = await prepareRun(h.ctx, {
    options: {
      message: [], readStdin: false, provider: "openai-compatible", model: "local-test", endpoint: h.endpoint,
      session: "sess-title-1", sessionTitle: true, format: "stream-json",
    },
    sink: h.sink, permissionMode: "non_interactive",
  });
  assert.equal(isRunFailure(scaffold), false);
  if (isRunFailure(scaffold)) return;
  t.after(scaffold.close);

  const outcome = await runOneTurn(h.ctx, scaffold, "帮我把长沙做成一个介绍 PPT", h.sink, "non_interactive", {});
  assert.ok("result" in outcome && outcome.exitCode === 0);

  const titleRequests = h.requests.filter(isTitleRequest);
  assert.equal(titleRequests.length, 1);
  assert.deepEqual((titleRequests[0] as { tools?: unknown }).tools ?? [], []);
  const titleUser = titleRequests[0]?.messages.find(message => message.role === "user")?.content ?? "";
  assert.match(titleUser, /帮我把长沙做成一个介绍 PPT/);

  const events = h.events();
  const titleIndex = events.findIndex(event => event.type === "session_title");
  const resultIndex = events.findIndex(event => event.type === "run_result");
  assert.ok(titleIndex >= 0, "session_title event missing");
  assert.ok(resultIndex > titleIndex, "session_title must precede run_result");
  assert.deepEqual(events[titleIndex], { type: "session_title", sessionId: "sess-title-1", title: "整理会话标题" });

  const loaded = loadSessionMeta(sessionsDir(h.ctx.homeDir, h.ctx.env), "sess-title-1");
  assert.ok(loaded.ok);
  if (loaded.ok) assert.equal(loaded.meta.title, "整理会话标题");
});

test("without --session-title a new session makes no auxiliary title request", async (t) => {
  const h = await harness(t);
  const scaffold = await prepareRun(h.ctx, {
    options: {
      message: [], readStdin: false, provider: "openai-compatible", model: "local-test", endpoint: h.endpoint,
      session: "sess-plain-1", format: "stream-json",
    },
    sink: h.sink, permissionMode: "non_interactive",
  });
  assert.equal(isRunFailure(scaffold), false);
  if (isRunFailure(scaffold)) return;
  t.after(scaffold.close);

  const outcome = await runOneTurn(h.ctx, scaffold, "普通任务", h.sink, "non_interactive", {});
  assert.ok("result" in outcome && outcome.exitCode === 0);
  assert.equal(h.requests.filter(isTitleRequest).length, 0);
  assert.equal(h.events().some(event => event.type === "session_title"), false);
  const loaded = loadSessionMeta(sessionsDir(h.ctx.homeDir, h.ctx.env), "sess-plain-1");
  assert.ok(loaded.ok);
  if (loaded.ok) assert.equal(loaded.meta.title, undefined);
});

test("a resumed session never runs the title layer again", async (t) => {
  const h = await harness(t);
  const first = await prepareRun(h.ctx, {
    options: {
      message: [], readStdin: false, provider: "openai-compatible", model: "local-test", endpoint: h.endpoint,
      session: "sess-resume-1", sessionTitle: true, format: "stream-json",
    },
    sink: h.sink, permissionMode: "non_interactive",
  });
  assert.equal(isRunFailure(first), false);
  if (isRunFailure(first)) return;
  await runOneTurn(h.ctx, first, "第一轮任务", h.sink, "non_interactive", {});
  await first.close();

  const before = h.requests.length;
  const resumed = await prepareRun(h.ctx, {
    options: {
      message: [], readStdin: false, provider: "openai-compatible", model: "local-test", endpoint: h.endpoint,
      resume: "sess-resume-1", sessionTitle: true, format: "stream-json",
    },
    sink: h.sink, permissionMode: "non_interactive",
  });
  assert.equal(isRunFailure(resumed), false);
  if (isRunFailure(resumed)) return;
  t.after(resumed.close);
  const outcome = await runOneTurn(h.ctx, resumed, "第二轮任务", h.sink, "non_interactive", {});
  assert.ok("result" in outcome && outcome.exitCode === 0);
  assert.equal(h.requests.length, before + 1, "resume must add exactly the main turn request");
  assert.equal(h.requests.filter(isTitleRequest).length, 1);
});