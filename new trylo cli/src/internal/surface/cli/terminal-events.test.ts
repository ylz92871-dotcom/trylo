import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { CliRunResult, CliStreamEvent } from "../../protocol/cli-stream.js";
import { testScratchPath } from "../../testing/scratch.js";
import type { CliContext } from "./context.js";
import { createProjection } from "./render.js";
import { terminalTextSink } from "./terminal-events.js";
import { displayWidth } from "./tui/columns.js";
import { stripAnsi } from "./tui/theme.js";

const usage = { inputTokens: 12, outputTokens: 4, totalTokens: 16 };
const result: CliRunResult = {
  type: "run_result", sessionId: "s", turnId: "t", status: "completed", finishReason: "stop",
  durationMs: 1200, iterations: 2, lastMessage: "不要重复打印", usage,
};

function fixture(t: TestContext, columns = 80) {
  const cwd = mkdtempSync(testScratchPath("terminal-events-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const out: string[] = [];
  const err: string[] = [];
  const ctx: CliContext = {
    cwd, homeDir: cwd, env: { TRYLO_HOME: join(cwd, "profile"), NO_COLOR: "1" },
    nodeVersion: "v24", stdinIsTty: false, stderrIsTty: true, stdoutIsTty: true,
    readDir: () => [], readFile: () => undefined, writeFile: () => false, isDirectory: () => true,
    readLine: async () => undefined, readSecret: async () => undefined, readStdin: async () => "",
    stdout: text => out.push(text), stderr: text => err.push(text),
    terminalSize: () => ({ columns, rows: 20 }), now: () => 0, newId: prefix => prefix + "-test",
  };
  const sink = { stdout: ctx.stdout, stderr: ctx.stderr };
  const projection = createProjection("text", terminalTextSink(ctx, sink));
  return { ctx, sink, send: projection.onEvent, out: () => out.splice(0).join(""), err: () => err.splice(0).join("") };
}

test("ordinary run styles only the human diagnostic stream and preserves fixture stdout and JSON", async t => {
  const { handleRun } = await import("./run-command.js");
  const fx = fixture(t);
  writeFileSync(join(fx.ctx.cwd, "package.json"), JSON.stringify({ name: "events-fixture" }));
  const options = { message: ["Read package.json"], provider: "fixture", readStdin: false };
  const ctx = { ...fx.ctx, env: { ...fx.ctx.env, NO_COLOR: "" } };
  assert.equal(await handleRun(ctx, options, fx.sink), 0);
  const message = fx.out();
  assert.match(message, /events-fixture/);
  const human = fx.err();
  assert.match(human, /\x1b\[/);
  assert.match(stripAnsi(human), /运行中[\s\S]*工具.*read_file[\s\S]*已完成/);
  assert.doesNotMatch(human, /usage in=|result status=/);

  assert.equal(await handleRun({ ...ctx, stderrIsTty: false }, options, fx.sink), 0);
  assert.equal(fx.out(), message);
  assert.match(fx.err(), /session .* turn [\s\S]*usage in=[\s\S]*result status=completed/);
  assert.equal(await handleRun(ctx, { ...options, format: "stream-json" }, fx.sink), 0);
  const events = fx.out().trim().split("\n").map(line => JSON.parse(line));
  assert.equal(events[0].type, "run_start");
  assert.equal(events.at(-1).type, "run_result");
  assert.doesNotMatch(fx.err(), /\x1b|工具|已完成/);
});

test("a live tool shows its outcome and duration, and only a recorded question announces a wait", t => {
  const fx = fixture(t);
  fx.send({ type: "tool_use", name: "request_user_input_async", toolCallId: "ask-1", input: { secret: "private" } });
  const start = fx.err();
  assert.match(start, /异步提问/);
  assert.doesNotMatch(start, /等待你回答|private/);
  fx.send({ type: "tool_result", name: "request_user_input_async", toolCallId: "ask-1", status: "succeeded",
    durationMs: 320, output: "question request q-1 recorded:\n选用哪一份？", truncated: false });
  const waiting = fx.err();
  assert.match(waiting, /320ms/);
  assert.match(waiting, /等待你回答.*q-1/);
  assert.match(waiting, /选用哪一份/);
  fx.send({ type: "tool_result", name: "ask_user_question", toolCallId: "ask-2", status: "failed",
    code: "permission_denied", message: "拒绝理由", output: "", truncated: false });
  const denied = fx.err();
  assert.match(denied, /已拒绝[\s\S]*拒绝理由/);
  assert.doesNotMatch(denied, /等待你回答|已完成/);
});

test("live status events preserve answer boundaries, hide private observations and skip identical transitions", t => {
  const fx = fixture(t, 38);
  const member = { type: "subagent", kind: "update", status: "waiting", id: "child-1", displayName: "审阅",
    prompt: "secret prompt", result: "private result" } as const;
  const events: CliStreamEvent[] = [
    { type: "message_start" }, { type: "message_delta", text: "开头" }, member, member,
    { type: "compact", status: "completed", reason: "auto", tokensBefore: 60, tokensAfter: 25 },
    { type: "message_delta", text: "结尾" }, { type: "message_end" },
    { ...member, kind: "end", status: "done", parked: true }, member,
  ];
  for (const event of events) fx.send(event);
  assert.equal(fx.out(), "开头结尾\n");
  const diagnostic = fx.err();
  assert.equal(diagnostic.match(/等待中/g)?.length, 1);
  assert.match(diagnostic, /审阅/);
  assert.match(diagnostic, /已暂存/);
  assert.match(diagnostic, /60 → 25/);
  assert.doesNotMatch(diagnostic, /private|secret|重试|\x1b/);
  assert.ok(diagnostic.split("\n").every(line => displayWidth(line) <= 38));
});

test("warnings remain actionable, repeated usage settles once, cancellation cannot look successful", t => {
  const fx = fixture(t);
  const warning = { type: "warning", code: "quota", message: "quota - 额度不足\x1b[2J" } as const;
  fx.send(warning);
  fx.send(warning);
  assert.match(fx.err(), /^\s*警告 · quota · 额度不足[^\n]*\n$/);
  fx.send({ type: "warning", code: "permission_user_cancelled", message: "" });
  assert.match(fx.err(), /已取消授权，本轮停止，操作未执行。/);
  fx.send({ type: "usage", usage });
  fx.send({ type: "usage", usage });
  fx.send({ ...result, status: "cancelled", finishReason: "cancelled", auxiliaryUsageStatus: "partial" });
  const end = fx.err();
  assert.equal(end.match(/16 tokens/g)?.length, 1);
  assert.match(end, /已取消/);
  assert.match(end, /1\.2s/);
  assert.match(end, /用量不完整/);
  assert.doesNotMatch(end, /已完成|重试|不要重复打印|\x1b/);
});
