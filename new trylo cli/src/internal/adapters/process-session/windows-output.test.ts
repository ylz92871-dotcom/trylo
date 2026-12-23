import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { attachSessionOutput } from "./session-output.js";
import { createBoundedBuffer } from "./output-buffer.js";

test("Windows terminal output is identical at every UTF-8 and GBK packet boundary", () => {
  const bytes = Buffer.concat([
    Buffer.from("UTF-8 目录 😀 | "),
    Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), // GBK 中文
    Buffer.from(" | 原文"),
  ]);
  for (let split = 0; split <= bytes.length; split++) {
    const buffer = createBoundedBuffer(256, "windows-mixed");
    buffer.write(bytes.subarray(0, split));
    const first = buffer.read(256).text;
    buffer.write(bytes.subarray(split));
    buffer.end();
    assert.equal(first + buffer.read(256).text, "UTF-8 目录 😀 | 中文 | 原文", `split at byte ${split}`);
  }
});

test("Windows terminal output retains a partial scalar until a real stream end", () => {
  const buffer = createBoundedBuffer(256, "windows-mixed");
  buffer.write(Buffer.from([0xe4, 0xb8]));
  assert.equal(buffer.read(256).text, "");
  buffer.write(Buffer.from([0xad, 0xf0, 0x9f]));
  assert.equal(buffer.read(256).text, "中");
  buffer.end();
  assert.ok(buffer.read(256).text.length > 0, "the terminal must account for its remaining bytes");
});

test("Windows pipe channels preserve split mixed text and keep raw durable output", () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr });
  const buffer = createBoundedBuffer(256);
  const raw: Buffer[] = [];
  attachSessionOutput({ child, buffer, waiters: new Set() }, bytes => raw.push(bytes), "windows-mixed");
  stdout.write(Buffer.from([0xd6]));
  stderr.write(Buffer.from("目录").subarray(0, 2));
  assert.equal(buffer.read(256).text, "");
  stdout.write(Buffer.from([0xd0, 0xce, 0xc4]));
  stderr.write(Buffer.from("目录").subarray(2));
  assert.equal(buffer.read(256).text, "中文目录");
  assert.deepEqual(Buffer.concat(raw), Buffer.concat([Buffer.from([0xd6]), Buffer.from("目录").subarray(0, 2),
    Buffer.from([0xd0, 0xce, 0xc4]), Buffer.from("目录").subarray(2)]));
  child.emit("close");
});
