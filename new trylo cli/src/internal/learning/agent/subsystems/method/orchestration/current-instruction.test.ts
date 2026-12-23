import assert from "node:assert/strict";
import test from "node:test";
import { variantOf } from "../assets/archive.js";
import { compileSlot } from "./compile.js";
import type { VariantRecord } from "../domain/contracts.js";

const toolNames = ["inspect"];

function method(id: string, hint: string, outcomes = "") {
  return variantOf({ versionId: id, proposalId: "p-" + id,
    card: { schemaVersion: 1, labels: [], hint, appliesWhen: { tools: toolNames },
      lineage: { createdFrom: { turnId: "start", beat: 1, reason: "containment" } } },
    accounting: Array.from(outcomes, item => item === "+" ? "supports" : "counterexamples"),
  });
}

function select(items: readonly VariantRecord[], cue: string) {
  const pick = (archive: readonly VariantRecord[]) => compileSlot({ archive, retrievalCue: cue, toolNames,
    hookLabels: undefined, currentFamily: undefined, slotCards: 2, slotChars: 1200 }).variants.map(v => v.versionId);
  const selected = pick(items);
  assert.deepEqual(pick([...items].reverse()), selected);
  return selected;
}

const formats = [method("x", "Inspect avro metadata before reading.", "+++"),
  method("y", "Inspect parquet metadata before reading."), method("z", "Inspect orc metadata before reading.")];

test("an unrelated prohibition or earlier format does not erase the explicit current choice", () => {
  assert.deepEqual(select(formats, "Inspect parquet metadata. Do not return extra prose."), ["y"]);
  assert.deepEqual(select(formats, "Use parquet, not avro. No examples."), ["y"]);
  assert.deepEqual(select(formats, "不要按 avro 处理，改用 parquet。不要返回注释。"), ["y"]);
  assert.deepEqual(select(formats, "之前用 avro，现在改用 parquet，禁止写入。"), ["y"]);
  assert.deepEqual(select(formats, "保存为 parquet 而非 avro。"), ["y"]);
  assert.deepEqual(select(formats, "The former format was avro. Now use parquet."), ["y"]);
});

test("explicit rejection cannot silently re-enter through evidence or the single remaining slot", () => {
  const popular = formats[0]!;
  assert.deepEqual(select(formats, "Do not use avro."), []);
  assert.deepEqual(select([popular], "禁止使用 avro。"), []);
  assert.deepEqual(select(formats, "严禁 avro，其他格式还没决定。"), []);
  assert.deepEqual(select([popular], "Only list the filenames. No changes."), ["x"]);
  assert.deepEqual(select([popular], "Do not return the file contents."), ["x"]);
  assert.deepEqual(select([popular, method("sleep", "Inspect parquet metadata before reading.", "--")],
    "Use parquet, not avro."), []);
});

test("a contrast inside a method is not a positive keyword, and irrelevant advice cannot beat a current identifier", () => {
  const hints = [method("n", "可按 nova 模式导入，保留边界。", "++"),
    method("r", "注册表改用 ridge，禁止混合 nova 数据。"),
    method("t", "按 tide 批次读取，不处理临时项目。")];
  assert.deepEqual(select(hints, "导入时仅纳入 ridge，保留所有合法记录，不要修改标题。"), ["r"]);
  assert.deepEqual(select(hints, "输入为 nova 模式，请勿覆盖源文件。"), ["n"]);
  assert.deepEqual(select(hints, "只处理 tide。请保持输出字段不变。"), ["t"]);
});

test("unopposed discriminating phrase required for a lexical override", () => {
  const hints = [method("first", "导入前要按合同原件校准。", "++"),
    method("second", "在非标准导入中执行凭证归档，勿略过差异检查。")];
  assert.deepEqual(select(hints, "这次需要凭证归档，禁止改原始表。"), ["second"]);
  assert.deepEqual(select(hints, "请做一次导入。"), ["first"]);
  assert.deepEqual(select(formats, "Compare parquet and orc."), ["x"]);
  assert.deepEqual(select(formats, "Inspect parquet.csv and report metadata."), ["x"]);
  assert.deepEqual(select(formats, "Use the default. Example: parquet."), ["x"]);
  assert.deepEqual(select(formats, "Read the metadata from this example: {\"format\":\"parquet\"}."), ["x"]);
  assert.deepEqual(select(formats, "Use not only avro but also parquet."), ["x"]);
  assert.deepEqual(select(formats, "Inspect metadata."), ["x"]);
});

test("changing only a negative instruction cannot turn a guess into supporting evidence", () => {
  const unknown = [method("a", "Read the records using fixed layout."), method("b", "Read the records using tagged layout.")];
  assert.deepEqual(select(unknown, "Do not use fixed layout."), []);
  assert.deepEqual(select(unknown, "Use tagged layout instead of fixed layout."), ["b"]);
  assert.deepEqual(select(unknown, "Neither fixed nor tagged layout can be assumed."), []);
});

test("a fragment in a separate clause and a shared attribute cannot jointly override past support", () => {
  const hints = [method("stored", "读取文件时使用上次的约定。", "++"),
    method("b", "按索引排列内容。"), method("c", "记录页码并保留索引。")];
  assert.deepEqual(select(hints, "更新页码。按默认规则显示索引。"), ["stored"]);
  assert.deepEqual(select(hints, "核实页码和索引。"), ["stored"]);
  assert.deepEqual(select(hints, "本次必须保留索引。"), ["c"]);
  assert.deepEqual(select(hints, "禁止删除页码。禁止重建索引。"), ["stored"]);
});
