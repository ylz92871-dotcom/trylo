import assert from "node:assert/strict";
import { test } from "node:test";
import { createChoice } from "./choice.js";
import { createCommandMenu } from "./composer-commands.js";
import { createComposer } from "./composer.js";
import { displayWidth } from "./frame.js";
import { colorPaint, stripAnsi } from "./theme.js";

test("an exact /mode reaches the permission menu even after navigating suggestions", async () => {
  let feed = (_chunk: string) => {};
  const composer = createComposer({
    io: { columns: () => 60, write: () => {} },
    keys: { start: receive => { feed = receive; }, suspend: () => {}, resume: () => {}, stop: () => {} },
  });

  try {
    const result = composer.compose("> ");
    feed("\x1b[200~/mode\x1b[201~");
    feed("\r");
    assert.equal(await result, "/mode");

    const menu = createCommandMenu();
    menu.move("/", 5);
    assert.equal(menu.selected("/mode")?.name, "/mode");
    menu.move("/mode", 1);
    assert.equal(menu.selected("/mode")?.name, "/model");
    assert.equal(menu.selected("/exit")?.name, "/exit");
  } finally {
    composer.stop();
  }
});

test("a slash popup aligns descriptions and keeps the selection on a short screen", () => {
  const menu = createCommandMenu();
  const plain = menu.rows("/", 64, undefined, 5);
  assert.equal(plain.length, 5);
  assert.equal(plain[0]?.indexOf("查看"), plain[1]?.indexOf("开始"));
  assert.ok(plain.every(row => stripAnsi(row) === row));

  menu.move("/", -1);
  const short = menu.rows("/", 37, colorPaint(), 2);
  assert.equal(short.length, 2);
  assert.match(stripAnsi(short[0] ?? ""), /›\s+\/exit\s+退出/);
  assert.notEqual(short[0], stripAnsi(short[0] ?? ""));
  assert.ok(short.every(row => displayWidth(stripAnsi(row)) <= 36));
  assert.equal(menu.rows("/", 37, undefined, 0).length, 0);
});

test("a selector keeps the actual choice in view through resizing, search and wraparound", () => {
  const choice = createChoice({
    title: "选择模型",
    items: Array.from({ length: 16 }, (_, index) => ({ id: String(index), label: `模型 ${index}`, detail: "中文".repeat(24) })),
    initialId: "14",
  });

  for (const height of [8, 5, 2, 1]) {
    const rows = choice.rows(30, colorPaint(), height);
    assert.ok(rows.length <= height && rows.every(row => displayWidth(stripAnsi(row)) <= 29));
    assert.match(stripAnsi(rows.join("\n")), /›\s+模型 14/);
  }

  choice.key({ kind: "down" });
  choice.key({ kind: "tab" });
  assert.deepEqual(choice.key({ kind: "enter" }), { kind: "done", id: "0" });
  choice.key({ kind: "paste", text: "模型 15" });
  assert.deepEqual(choice.key({ kind: "enter" }), { kind: "done", id: "15" });
});

test("pasted queries and multiline session previews cannot add uncounted terminal rows", () => {
  const choice = createChoice({
    title: "恢复会话",
    items: [{ id: "original", label: "新建文件\n第二行\x1b[0m", detail: "历史\t信息" }],
  });
  choice.key({ kind: "paste", text: "新建文件\r\n第二行" });
  const rows = choice.rows(50);
  assert.ok(rows.every(row => !/[\x00-\x1f\x7f]/.test(row)));
  assert.deepEqual(choice.key({ kind: "enter" }), { kind: "done", id: "original" });
});
