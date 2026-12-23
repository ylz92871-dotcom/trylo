import assert from "node:assert/strict";
import test from "node:test";
import { discovery, families, tasks, type Task } from "./corpus.js";
import { judge } from "./judge.js";
import { lessons } from "./lessons.js";
import { controlled } from "./respond.js";

function task(id: string): Task {
  const row = tasks.find(entry => entry.id === id);
  assert.ok(row);
  return row;
}

test("a unit is one complete request and the trained record is never the held-out request", () => {
  const all = [...tasks, ...discovery];
  assert.equal(new Set(all.map(row => JSON.stringify(row.input.work))).size, 90);
  assert.equal(new Set(all.map(row => row.id)).size, 90);
  assert.equal(tasks.length, 72);
  for (const family of families) {
    const rows = tasks.filter(row => row.family === family);
    assert.deepEqual(rows.map(row => row.kind), [
      "first", "repeat", "paraphrase", "transfer", "change", "recovery", "recovery",
      "reversal", "reversal", "boundary", "return", "reuse",
    ]);
    assert.equal(rows[3]!.condition, rows[10]!.condition);
    assert.ok(rows[10]!.step - rows[3]!.step > 20);
    for (const item of discovery.filter(row => row.family === family)) {
      const matches = rows.filter(row => row.condition === item.condition);
      assert.equal(matches[0]?.step, item.afterStep);
      assert.ok(matches[1]!.step > item.afterStep);
    }
  }
});

test("the responder receives only public material, and arbitrary relabeling cannot modify it", () => {
  for (const { input } of [...tasks, ...discovery]) {
    assert.deepEqual(Object.keys(input).sort(), ["instruction", "work"]);
    const previous = structuredClone(input);
    const output = controlled(input, null, null);
    assert.deepEqual(input, previous);
    assert.deepEqual(output, controlled(previous, null, null));
  }
});

const handChecked = [
  ["data-4", { totals: [["e1", 1], ["x9", -17]] }],
  ["tool-4", { name: "read_file", path: "city/atlas/卷二/scan", value: "南" }],
  ["tool-10", { name: null }],
  ["workflow-4", { order: ["ice", "sample", "box", "inspect", "load"], minutes: 14 }],
  ["workflow-9", { order: ["B", "C", "A", "D", "E"], minutes: 18 }],
  ["preference-4", { summary: ["2025-06-30", "晚餐/返款", "189.61"] }],
  ["preference-10", { summary: ["返款", "2025-10-01", "-0.03"] }],
  ["skill-4", { apply: ["A/1", "C/2"], manual: ["B/1", "A/2"] }],
  ["skill-9", { apply: ["log"], manual: ["pic"] }],
  ["collaboration-4", { editor: "Lou", reviewer: "Jim", cost: 14 }],
  ["collaboration-8", { editor: "Wy", reviewer: "Yo", cost: 4 }],
] as const;

test("literal business examples cover all six domains, transfer, reversals and near misses", () => {
  for (const [id, answer] of handChecked) {
    const row = task(id);
    const raw = JSON.stringify(answer);
    assert.equal(judge(row, raw, "completed").pass, true, id);
    assert.equal(judge(row, raw, "timeout").pass, false);
    assert.equal(judge(row, JSON.stringify({ ...answer, extra: true }), "completed").pass, false);
    assert.equal(judge(row, "\x60\x60\x60json\n" + raw + "\n\x60\x60\x60", "completed").pass, false);
  }
  const wrong = [
    ["tool-4", { name: "read_file", path: "city/atlas2/scan", value: "北" }],
    ["data-2", { totals: [["box", 1]] }],
    ["collaboration-4", { editor: "Jim", reviewer: "Jim", cost: 12 }],
    ["workflow-9", { order: ["A", "B", "C", "D", "E"], minutes: 18 }],
    ["skill-9", { apply: ["pic"], manual: ["log"] }],
  ] as const;
  for (const [id, answer] of wrong) assert.equal(judge(task(id), JSON.stringify(answer), "completed").pass, false);
});

test("a content defect alone must not be reported as a user correction of the field order", () => {
  const row = task("preference-1");
  const formatted = (summary: string[]) => JSON.stringify({ summary });
  const wrong = formatted(["2025-04-12", "出差", "83.11"]);
  const reordered = formatted(["出差", "2025-04-12", "83.10"]);
  assert.equal(judge(row, wrong, "completed").pass, false);
  assert.equal(judge(row, wrong, "completed").correction, null);
  assert.equal(judge(row, "{}", "completed").correction, null);
  assert.equal(judge(row, reordered, "completed").correction, "summary_order_base");
  assert.equal(judge(row, reordered, "cancelled").correction, null);
});

test("historical advice can be stale and does not override explicit user correction", () => {
  const row = task("skill-5");
  const stale = controlled(row.input, lessons.skill.base, null);
  assert.equal(judge(row, stale.final, "completed").pass, false);
  assert.equal(judge(row, controlled(row.input, null, null).final, "completed").pass, true);
  const corrected = task("preference-8");
  const reply = controlled(corrected.input, lessons.preference.base, null);
  assert.equal(reply.adoption, "declined");
  assert.equal(judge(corrected, reply.final, "completed").pass, true);
});
