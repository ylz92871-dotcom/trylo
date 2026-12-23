import assert from "node:assert/strict";
import { test } from "node:test";
import type { CliContext } from "../context.js";
import { workflowTerminal } from "../workflow-terminal.js";
import { createChoice, type ChoiceRequest } from "./choice.js";
import { createCommandMenu } from "./composer-commands.js";
import { lineIoOf } from "./io.js";
import { parseWorkCommand } from "./work-commands.js";
import { choiceLayout } from "./prompt-layout.js";
import { displayWidth } from "./columns.js";
import { stripAnsi } from "./theme.js";

const blue = "38;2;128;184;255";
const gold = "38;2;220;201;126";
const path = "/profile/theme.json";

function profile(saved?: string) {
  const writes: string[] = [];
  const data = new Map<string, string>();
  if (saved) data.set(path, saved);
  const ctx: CliContext = {
    env: { TRYLO_HOME: "/profile", COLORTERM: "truecolor" }, homeDir: "/home", stdinIsTty: true, stderrIsTty: true,
    cwd: "/project", nodeVersion: "v24", isDirectory: () => false, readDir: () => [],
    readStdin: async () => "", readSecret: async () => undefined, stdout: () => {}, now: () => 0, newId: prefix => prefix,
    readFile: (file: string) => data.get(file),
    writeFile: (file: string, text: string) => { writes.push(file); data.set(file, text); return true; },
    stderr: (_text: string) => {}, readLine: async () => undefined,
  };
  return { ctx, data, writes };
}

test("the interactive command menu discovers /theme and keeps custom color arguments", () => {
  assert.equal(createCommandMenu().selected("/the")?.name, "/theme");
  assert.deepEqual(parseWorkCommand("/theme #FF7799 #192031"), { name: "/theme", arg: "#FF7799 #192031" });
  assert.equal(parseWorkCommand("/themes-unrelated"), undefined);
});

test("saved preferences reach the actual composer and one-shot workflow events", () => {
  const { ctx, writes } = profile('{"theme":"blue"}');
  assert.ok(lineIoOf(ctx).paint!("accent", "Trylo").includes(blue));
  const view = workflowTerminal(ctx);
  view.title("工作流");
  assert.ok(view.text().includes(blue));
  assert.equal(writes.length, 0);
});

test("arrow keys preview the theme without a write, Escape cancels and Enter persists per profile", async () => {
  const { ctx, writes, data } = profile();
  const io = lineIoOf(ctx);
  const paint = io.paint!;
  assert.ok(paint("accent", "Trylo").includes(gold));
  assert.ok(io.theme);
  const preview = async (request: ChoiceRequest) => {
    const menu = createChoice(request);
    menu.key({ kind: "down" });
    const screen = choiceLayout(menu, { columns: 100, rows: 28 }, paint, true).rows.join("\n");
    assert.ok(screen.includes(blue));
    assert.match(screen, /48;2;24;36;53/);
    assert.equal(writes.length, 0);
    assert.ok(paint("accent", "Trylo").includes(gold));
    const cancel = menu.key({ kind: "escape" });
    assert.deepEqual(cancel, { kind: "done", id: undefined });
    return undefined;
  };
  await io.theme.open({ ...io, choose: preview }, "");
  assert.equal(writes.length, 0);
  assert.ok(paint("accent", "Trylo").includes(gold));
  await io.theme.open({ ...io, choose: async () => "blue" }, "");
  assert.deepEqual(writes, [path]);
  assert.equal(JSON.parse(data.get(path)!).theme, "blue");
  assert.ok(paint("accent", "Trylo").includes(blue));
  assert.ok(lineIoOf(ctx).paint!("accent", "Trylo").includes(blue));
  await io.theme.open(io, "default");
  assert.ok(paint("accent", "Trylo").includes(gold));
});

test("custom colors preview in narrow terminals, and bad data cannot paint escape sequences", async () => {
  const { ctx, writes } = profile('{"theme":"#ff33ff\\u001b[2J"}');
  const io = lineIoOf(ctx);
  assert.ok(io.theme);
  assert.ok(io.paint!("accent", "Trylo").includes(gold));
  await io.theme.open(io, "#12\u001b[2J");
  assert.equal(writes.length, 0);
  await io.theme.open({ ...io, choose: async request => {
    const menu = createChoice(request);
    menu.key({ kind: "paste", text: "#ff7799 #fffafa" });
    const rows = choiceLayout(menu, { columns: 40, rows: 12 }, io.paint!, false).rows;
    assert.ok(rows.every(row => displayWidth(stripAnsi(row)) < 40));
    assert.match(rows.join(""), /48;2;255;250;250/);
    const selection = menu.key({ kind: "enter" });
    assert.equal(selection.kind, "done");
    return selection.id;
  } }, "");
  assert.match(io.paint!("accent", "hello"), /38;2;255;119;153/);
  assert.match(io.paint!("panel", "hello"), /48;2;255;250;250/);
  assert.equal(writes.length, 1);
});

test("bad JSON, failed writes and disabled color never break the session", async () => {
  const { ctx } = profile("{");
  const io = lineIoOf({ ...ctx, writeFile: () => false });
  assert.ok(io.theme);
  const feedback: string[] = [];
  await io.theme.open({ ...io, write: text => feedback.push(text) }, "blue");
  assert.match(feedback.join(""), /保存失败/);
  assert.match(io.paint!("accent", "x"), /38;2;220;201;126/);
  for (const env of [{ NO_COLOR: "1" }, { TERM: "dumb" }]) {
    const disabled = lineIoOf({ ...ctx, env: { ...ctx.env, ...env } });
    await disabled.theme!.open(disabled, "blue");
    assert.equal(disabled.paint!("accent", "plain"), "plain");
  }
  assert.equal(lineIoOf({ ...ctx, stderrIsTty: false }).paint!("accent", "plain"), "plain");
});

test("the native palette inherits terminal ink and ANSI16 approximates custom colors", async () => {
  const { ctx } = profile();
  const io = lineIoOf({ ...ctx, env: { TRYLO_HOME: "/profile" } });
  assert.ok(io.theme);
  await io.theme.open(io, "#FF44CC");
  assert.match(io.paint!("accent", "test"), /\x1b\[1;35m/);
  assert.doesNotMatch(io.paint!("selected", "test"), /48;2;/);
  await io.theme.open(io, "terminal");
  assert.equal(io.paint!("panel", "test"), "test");
  assert.equal(io.paint!("selected", "test"), "\x1b[7mtest\x1b[0m");
});

test("identical accent and background still have legible panel and selection text", async () => {
  const { ctx } = profile();
  const io = lineIoOf(ctx);
  await io.theme!.open(io, "#000000 #000000");
  assert.match(io.paint!("selected", "selected"), /48;2;0;0;0;38;2;255;255;255/);
  assert.match(io.paint!("panelAccent", "title"), /48;2;0;0;0;38;2;255;255;255/);
  await io.theme!.open(io, "#FFFFFF #FFFFFF");
  assert.match(io.paint!("panel", "text"), /48;2;255;255;255;38;2;0;0;0/);
});
