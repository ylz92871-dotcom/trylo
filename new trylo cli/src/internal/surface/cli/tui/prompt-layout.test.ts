import assert from "node:assert/strict";
import { test } from "node:test";
import { createComposer } from "./composer.js";
import { createComposerScreen } from "./composer-screen.js";
import { tuiApprovalCallbacks } from "./approval-ui.js";
import { renderFrame, displayWidth } from "./frame.js";
import { createPainter } from "./painter.js";
import { emptyTuiState, reduceTuiEvent } from "./state.js";
import { statusBar } from "./status-bar.js";
import { stripAnsi, noPaint } from "./theme.js";

const state = emptyTuiState({
  providerId: "AMD", model: "DeepSeek-V4-Flash-Vision-Exp", permissionMode: "confirm",
  workspaceRoot: "D:/CC/我的项目", sessionId: "repl-private-id", contextTokenLimit: 100000, maxIterations: 8,
});

function terminal(columns: number, rows: number) {
  let feed = (_text: string) => {};
  let resize = () => {};
  const writes: string[] = [];
  const io = { write: (text: string) => writes.push(text), columns: () => columns, rows: () => rows, paint: noPaint };
  const screen = createComposerScreen(io);
  const composer = createComposer({
    io, screen,
    keys: {
      start: handler => { feed = handler; },
      onResize: redraw => { resize = redraw; },
      stop: () => {}, suspend: () => {}, resume: () => {},
    },
    schedule: () => () => {},
  });
  return {
    composer, screen, feed, take: () => writes.splice(0).join(""),
    resize(width: number) { columns = width; resize(); },
  };
}

const home = { kind: "home" as const, state };

test("streaming markup uses the same heading, list and table rows as the settled answer", () => {
  const text = "## 任务筛选\n- **全部**\n\n| 选项 | 数量 |\n| --- | --- |\n| 待办 | 3 |";
  const pending = { ...state, pending: { text } };
  const preview = renderFrame(pending, 40);
  assert.doesNotMatch(preview, /##|\*\*/);
  assert.match(preview, /│.*待办.*│/);
  assert.equal(preview, renderFrame(reduceTuiEvent(pending, { type: "message_end" }, 40), 40));
});

test("a command chooser can be dismissed without leaving slash input in scrollback", async () => {
  const tty = terminal(80, 24);
  const sent = tty.composer.compose("> ", home);
  tty.feed("\x1b[200~/models\x1b[201~");
  tty.take();
  tty.feed("\r");
  assert.equal(await sent, "/models");
  assert.doesNotMatch(tty.take(), /\/models/);
  assert.ok(tty.screen.isEmpty());
  tty.screen.commit("已切换模型\n");
  assert.ok(!tty.screen.isEmpty());
  tty.composer.stop();
});

test("submitting a follow-up preserves the live painter's position on the shared screen", () => {
  const tty = terminal(80, 24);
  const queued: string[] = [];
  tty.composer.beginCapture(line => queued.push(line));
  const painter = createPainter({
    screen: tty.screen, captureView: tty.composer.captureView, write: tty.screen.commit,
    readLine: async () => undefined, size: () => ({ columns: 80, rows: 24 }), schedule: flush => flush(),
  }, 0);
  tty.feed("\x1b[200~追加\x1b[201~");
  painter.request({ ...state, running: true, pending: { text: "正在生成的内容" } });
  tty.take();
  tty.feed("\r");
  painter.refresh?.();
  const frame = tty.take();
  assert.deepEqual(queued, ["追加"]);
  assert.doesNotMatch(frame, /正在生成的内容|\n\n\n/);
  painter.settle(state);
  tty.composer.stop();
});

test("a short reply leaves the editor at the foot of the terminal without committing blank lines", () => {
  const writes: string[] = [];
  const screen = createComposerScreen({ write: text => writes.push(text), columns: () => 80, rows: () => 24 });
  screen.commit("一条消息\n");
  screen.draw(["回答", "草稿", "发送"], 1, 0, 1);
  const output = writes.join("");
  assert.equal(output.split("\n").length, 23);
  assert.ok(output.indexOf("回答") < output.indexOf("\n\n"));
  screen.clear();
  assert.ok(writes.join("").endsWith("\x1b[20A\r\x1b[J"));
});

test("approval exposes the action and multiline arguments before a cancel, without terminal commands", async () => {
  const writes: string[] = [];
  const approval = tuiApprovalCallbacks({
    write: text => writes.push(text), readLine: async () => undefined,
    size: () => ({ columns: 40, rows: 20 }), choose: async () => undefined,
  }, {});
  const result = await approval.requestApproval?.({
    name: "write_file", toolCallId: "write-1", pattern: "x",
    arguments: { path: "演示.md", content: "段落一\n段落二\x1b[2J" },
  });
  const preview = writes.join("");
  assert.match(preview, /写入.*演示.md/);
  assert.match(preview, /段落一\n.*段落二/);
  assert.doesNotMatch(preview, /\x1b/);
  assert.equal(result?.resolution, "cancelled");
});

test("the opening prompt is the single model and workspace surface, cleared on submit", async () => {
  const tty = terminal(104, 30);
  const sent = tty.composer.compose("> ", home);
  const opening = tty.take();

  assert.match(opening, /输入/);
  assert.equal(opening.split(state.facts.model).length, 2);
  assert.match(opening, /我的项目/);
  assert.match(opening, /逐项确认/);
  assert.match(opening, /\/models/);
  assert.doesNotMatch(opening, /iter |repl-private-id|\x1b\[[\d;]*m/);
  assert.ok(opening.indexOf("█") > 0);

  tty.feed("\x1b[200~检查中文\n第二行\x1b[201~");
  tty.take();
  tty.feed("\r");
  assert.equal(await sent, "检查中文\n第二行");
  const committed = tty.take();

  assert.match(committed, /检查中文[\s\S]*第二行/);
  assert.doesNotMatch(committed, /\/models|█|输入需求/);
  tty.composer.stop();
});

test("resize repaints a bounded draft with the cursor in view and preserves original input", async () => {
  const tty = terminal(120, 10);
  const sent = tty.composer.compose("> ", home);
  const text = Array.from({ length: 14 }, (_, i) => "第" + i + "行" + "中".repeat(18)).join("\n");

  tty.feed("\x1b[200~" + text + "\x1b[201~");
  tty.take();
  tty.resize(34);
  const redraw = tty.take();
  assert.match(redraw, /中/);
  assert.ok(redraw.split("\n").length <= 10);
  for (const row of redraw.split("\n")) {
    assert.ok(displayWidth(row.replace(/\x1b\[[\d;]*[A-Za-z]|\r/g, "")) < 34);
  }
  tty.feed("\r");
  assert.equal(await sent, text);
  tty.composer.stop();
});

test("idle and running status exclude wire diagnostics even on a wide screen", () => {
  assert.doesNotMatch(statusBar(state, 200), /repl-private-id|iter|idle/);
  assert.doesNotMatch(renderFrame(state, 80, noPaint), /\x1b/);
  const active = { ...state, running: true, pendingInputCount: 2 };
  assert.match(statusBar(active, 48), /排队 2/);
  assert.match(statusBar(active, 48), /运行中/);

  for (const width of [16, 24, 40, 80, 120]) {
    assert.ok(displayWidth(statusBar(active, width)) <= width);
  }
});

test("live input owns the cursor, releases the live area before approval and never clears the approval on resume", () => {
  const writes: string[] = [];
  const tty = terminal(80, 24);
  tty.composer.beginCapture(() => {});
  tty.feed("\x1b[200~测试追加\x1b[201~\x1b[D\x1b[D");
  const painter = createPainter({
    write: text => writes.push(text), readLine: async () => undefined,
    size: () => ({ columns: 80, rows: 24 }), schedule: flush => flush(),
    captureView: tty.composer.captureView,
  }, 0);

  const running = { ...state, running: true, pending: { text: "处理文档" } };
  painter.request(running);
  const output = writes.splice(0).join("");
  assert.match(output, /测试追加/);
  assert.match(output, /Ctrl\+C 停止/);
  assert.doesNotMatch(output, /历史/);
  assert.match(output, /\x1b\[\d+G$/);
  painter.pause();
  assert.match(writes.splice(0).join(""), /\x1b\[J/);
  painter.request(running);
  assert.equal(writes.length, 0);
  painter.resume();
  assert.doesNotMatch(writes.join("").split("处理文档")[0] ?? "", /\x1b\[\d+A/);
  painter.settle({ ...running, running: false });
  assert.ok(!stripAnsi(writes.at(-1) ?? "").includes("测试追加"));
  tty.composer.stop();
});
