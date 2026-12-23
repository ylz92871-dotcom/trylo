import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProviderEvent, ProviderPort, ProviderRequest } from "../../ports/provider.js";
import { parseArgs } from "./args.js";
import {
  SESSION_TITLE_INSTRUCTION,
  SESSION_TITLE_MAX_CHARS,
  SESSION_TITLE_PROMPT_MAX_CHARS,
  buildSessionTitleRequest,
  normalizeGeneratedTitle,
  sessionTitlePromptText,
  startSessionTitleGeneration,
} from "./session-title.js";
import { USAGE } from "./usage.js";

function scriptedProvider(events: ReadonlyArray<ProviderEvent>, onRequest?: (request: ProviderRequest, signal: AbortSignal) => void): ProviderPort {
  return {
    async *stream(request, signal) {
      onRequest?.(request, signal);
      for (const event of events) yield event;
    },
  };
}

function textEvents(...parts: ReadonlyArray<string>): ReadonlyArray<ProviderEvent> {
  return [
    { type: "text_start", blockId: "title" },
    ...parts.map((text): ProviderEvent => ({ type: "text_delta", blockId: "title", text })),
    { type: "text_end", blockId: "title" },
    { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false },
  ];
}

test("normalizer keeps one clean title from noisy model decoration", () => {
  assert.equal(normalizeGeneratedTitle('Title: "**修复登录页崩溃**"'), "修复登录页崩溃");
  assert.equal(normalizeGeneratedTitle("标题：制作长沙介绍 PPT。"), "制作长沙介绍 PPT");
  assert.equal(normalizeGeneratedTitle("```text\n- Refactor the session title layer!\n```"), "Refactor the session title layer");
  assert.equal(normalizeGeneratedTitle("\n\n「整理项目文件」\n"), "整理项目文件");
  assert.equal(normalizeGeneratedTitle("“排查 D 盘空间”"), "排查 D 盘空间");
  assert.equal(normalizeGeneratedTitle("第一行标题\n第二行解释"), "第一行标题");
  assert.equal(normalizeGeneratedTitle("   \n\n  "), undefined);
  assert.equal(normalizeGeneratedTitle("。。"), undefined);
});

test("normalizer bounds an overlong title on a character boundary", () => {
  const long = "一二三四五六七八九十".repeat(6);
  const normalized = normalizeGeneratedTitle(long);
  assert.equal(normalized === undefined ? 0 : Array.from(normalized).length, SESSION_TITLE_MAX_CHARS);
});

test("the request is tool-free, marked, and bounded no matter how large the first prompt is", () => {
  const huge = `第一行任务说明\n${"细节 ".repeat(4000)}`;
  const request = buildSessionTitleRequest("title-model", huge);
  assert.equal(request.model, "title-model");
  assert.equal(request.attemptId, "session-title");
  assert.deepEqual(request.tools, []);
  assert.equal(request.messages[0]?.role, "system");
  assert.equal(request.messages[0]?.content, SESSION_TITLE_INSTRUCTION);
  assert.match(SESSION_TITLE_INSTRUCTION, /trylo session titler/);
  assert.equal(request.messages[1]?.role, "user");
  assert.ok(request.messages[1]!.content.includes("第一行任务说明"));
  assert.ok(Array.from(request.messages[1]!.content).length < SESSION_TITLE_PROMPT_MAX_CHARS + 40);
  assert.equal(Array.from(sessionTitlePromptText("字".repeat(SESSION_TITLE_PROMPT_MAX_CHARS + 50))).length, SESSION_TITLE_PROMPT_MAX_CHARS);
});

test("a clean stop delivers the normalized title exactly once", async () => {
  const requests: ProviderRequest[] = [];
  const titles: string[] = [];
  const task = startSessionTitleGeneration({
    provider: scriptedProvider(textEvents("“", "优化会话", "标题层”", "。"), (request) => requests.push(request)),
    model: "small-model",
    prompt: "帮我优化一下会话标题，现在都是一句话",
    onTitle: (title) => titles.push(title),
  });
  await task.settled;
  assert.deepEqual(titles, ["优化会话标题层"]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.model, "small-model");
  assert.deepEqual(requests[0]?.tools, []);
});

test("provider errors, truncation and empty replies leave the fallback title untouched", async () => {
  for (const events of [
    [{ type: "error", class: "network", retryable: false, phase: "before_headers", message: "boom" }],
    [{ type: "text_delta", blockId: "title", text: "半截" }],
    [
      { type: "text_delta", blockId: "title", text: "截断的标题" },
      { type: "finish", reason: "length", rawReason: "length", requiresFollowUp: false },
    ],
    [{ type: "text_delta", blockId: "title", text: "。。。" }, { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false }],
  ] satisfies ReadonlyArray<ReadonlyArray<ProviderEvent>>) {
    const titles: string[] = [];
    const task = startSessionTitleGeneration({
      provider: scriptedProvider(events),
      model: "m",
      prompt: "some task",
      onTitle: (title) => titles.push(title),
    });
    await task.settled;
    assert.deepEqual(titles, []);
  }
});

test("an aborted turn sends no title request, and aborting mid-flight settles without a title", async () => {
  let calls = 0;
  const port: ProviderPort = {
    async *stream() {
      calls += 1;
      yield { type: "text_delta", blockId: "title", text: "never used" } as const;
    },
  };

  const cancelled = new AbortController();
  cancelled.abort();
  const before = startSessionTitleGeneration({
    provider: port,
    model: "m",
    prompt: "task",
    signal: cancelled.signal,
    onTitle: () => assert.fail("cancelled task must not deliver a title"),
  });
  await before.settled;
  assert.equal(calls, 0);

  const titles: string[] = [];
  const task = startSessionTitleGeneration({
    provider: port,
    model: "m",
    prompt: "task",
    onTitle: (title) => titles.push(title),
  });
  task.abort();
  await task.settled;
  assert.ok(calls <= 1);
  assert.deepEqual(titles, []);
});

test("a throwing title sink never rejects the settled promise", async () => {
  const task = startSessionTitleGeneration({
    provider: scriptedProvider(textEvents("标题")),
    model: "m",
    prompt: "task",
    onTitle: () => {
      throw new Error("sink exploded");
    },
  });
  await task.settled;
});

test("--session-title is an explicit presence-only run flag", () => {
  const absent = parseArgs(["run", "task"]);
  const present = parseArgs(["run", "--session-title", "--session", "s1", "task"]);
  assert.equal(absent.kind, "run");
  assert.equal(present.kind, "run");
  if (absent.kind !== "run" || present.kind !== "run") throw new Error("fixture parse failed");
  assert.equal(absent.options.sessionTitle, undefined);
  assert.equal(present.options.sessionTitle, true);
  assert.match(USAGE.split("\n").find(line => line.includes("--session-title")) ?? "", /session title/);
});