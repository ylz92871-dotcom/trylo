import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { testScratchPath } from "../../testing/scratch.js";
import type { CliContext } from "./context.js";
import { prepareRun, isRunFailure, runOneTurn } from "./run-command.js";

type Request = { tools?: { function: { name: string } }[]; messages: { role: string; content: string }[] };

test("a current request can skip local skill discovery and calls without widening the next turn", async t => {
  const root = mkdtempSync(testScratchPath("skill-choice-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const area = path.join(root, ".trylo", "skills", "local-check");
  mkdirSync(area, { recursive: true });
  writeFileSync(path.join(area, "SKILL.md"), "---\ndescription: local-example-only\n---\nRead a sample.");
  const seen: Request[] = [];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (_url, options) => {
    assert.equal(typeof options?.body, "string");
    seen.push(JSON.parse(String(options?.body)));
    return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":null}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { "Content-Type": "text/event-stream" } });
  };
  let next = 0;
  const ctx: CliContext = {
    cwd: root, homeDir: root, env: { TRYLO_HOME: path.join(root, "profile"), TRYLO_API_KEY: "fixture-only" },
    platform: "win32", nodeVersion: "v24", stdinIsTty: false,
    readFile(file) { try { return readFileSync(file, "utf8"); } catch { return undefined; } },
    isDirectory: file => statSync(file).isDirectory(), readDir: () => [], writeFile: () => false,
    readStdin: async () => "", readLine: async () => undefined, readSecret: async () => undefined,
    stdout: () => undefined, stderr: () => undefined, now: () => 0, newId: prefix => `${prefix}-${++next}`,
  };
  const sink = { stdout: () => undefined, stderr: () => undefined };
  const scaffold = await prepareRun(ctx, { options: { message: [], readStdin: false, provider: "openai-compatible",
    model: "fixture-model", endpoint: "https://fixture.invalid/v1/chat/completions" }, sink, permissionMode: "non_interactive" });
  if (isRunFailure(scaffold)) assert.fail(scaffold.message);
  t.after(scaffold.close);

  const request = async (text: string, tools: string[], caller = ctx) => {
    const before = seen.length;
    const outcome = await runOneTurn(caller, { ...scaffold, toolSelection: tools }, text, sink, "non_interactive", {});
    assert.ok("result" in outcome && outcome.exitCode === 0);
    assert.equal(seen.length, before + 1);
    return (seen.at(-1)?.tools ?? []).map(item => item.function.name).sort();
  };
  const selected = ["skill", "read_file"];
  assert.deepEqual(await request("请不要使用任何技能。归纳这段文字。", selected), ["read_file"]);
  assert.deepEqual(await request("Do not load skills. Use the supplied data.", ["skill"]), []);
  assert.deepEqual(await request("说明「请不要使用任何技能」是什么意思。", selected), ["read_file", "skill"]);
  assert.deepEqual(await request("请不要使用任何技能。", selected, { ...ctx, userSourceAvailable: false }), ["read_file", "skill"]);
  assert.deepEqual(await request("按原要求继续。", selected), ["read_file", "skill"]);
  assert.deepEqual(selected, ["skill", "read_file"]);
});
