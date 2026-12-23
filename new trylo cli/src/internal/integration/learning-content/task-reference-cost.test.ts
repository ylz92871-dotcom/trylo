import assert from "node:assert/strict";
import test from "node:test";
import { buildContentPacket } from "../../learning/central/content/material.js";
import { compileContentProcess } from "../../learning/central/content/process.js";
import { buildContentRecord, readContentRecords } from "./records.js";
import { contentRecallMaterialBatch } from "./sources/content-recall.js";
import { buildTaskContentReference } from "./task-reference.js";

const scope = "workspace:freight", ref = "manifest:shipment";
const rule = "Combine cartons by destination before reserving the cold storage bays.";
const condition = "Applies to refrigerated freight that has already cleared customs.";
const quote = "customs has released the cargo";
const review = "Check the updated release status before relying on the old note.";

function historicalRecord(rules = [rule]) {
  const first = buildContentPacket({ scope, domain: "tool", boardSequence: 0, requirements: [], answers: [], materials: [],
    records: [{ ref, runId: "old", sequence: 1, scope, origin: "user_statement", text: quote }] });
  assert.ok(first.ok);
  const output = compileContentProcess(first.value, JSON.stringify({ schemaVersion: 1, applications: [], preparations: [], relations: [],
    knowledge: rules.map((statement, index) => ({ id: "shipping-" + index, statement,
      conditions: condition, citations: [{ evidenceRef: ref, quote }] })) }),
  JSON.stringify({ schemaVersion: 1, assessments: [], comparisons: [], selectedRelationId: null,
    recommendation: { kind: "undetermined", reason: review, citations: [] } }));
  assert.ok(output.ok);

  const fact = buildContentRecord(first.value, output.value);
  const [record] = readContentRecords([{ ...fact, sequence: 1 }], scope, 1);
  assert.ok(record);
  return record;
}

function recalled() { return contentRecallMaterialBatch(historicalRecord(), scope); }

function render(batch: ReturnType<typeof recalled>, maximumChars = 12000) {
  const input = buildContentPacket({ ...batch, scope, domain: "tool", boardSequence: 1 });
  assert.ok(input.ok);
  return buildTaskContentReference(input.value, { sessionId: "fresh", turnId: "turn", maximumChars });
}

test("an ordinary reference carries a learned rule once with its original support, review and address", () => {
  const batch = recalled(), reference = render(batch);
  assert.ok(reference);
  for (const value of [rule, condition]) assert.equal(reference.text.split(value).length - 1, 1);
  for (const value of [quote, review, ref, ...batch.answers[0]!.supportRefs]) assert.ok(reference.text.includes(value), value);
  assert.equal(reference.contentFactIds.length, 1);
  assert.equal(reference.omittedAnswers, 0);
  assert.ok(!reference.text.includes("Original public result"));
  assert.ok(reference.text.includes("model_proposal"));
  assert.equal(render(batch, reference.text.length)?.text, reference.text);
  assert.notEqual(render(batch, reference.text.length - 1)?.omittedAnswers, 0);
  assert.ok(batch.records.some(row => row.text.includes(rule)), "the original full page is unchanged");
});

test("separate evidence is never collapsed into a similar claim with a different scope", () => {
  const batch = recalled();
  const updated = { ...batch, answers: batch.answers.map(row => ({ ...row, conditions: ["Pending customs approval."] })) };
  const reference = render(updated);
  assert.ok(reference);
  assert.ok(reference.text.includes(condition) && reference.text.includes("Pending customs approval."));
  assert.ok(reference.text.includes("Original public result"));
  assert.ok(reference.text.includes(quote) && reference.text.includes(review));
});

test("related claims reach the turn together and the receipt excludes any answers that did not fit", () => {
  const rules = [rule, "Reserve a separate bay for unpacked glass.", "Round each cold storage slot up separately.",
    "Count insulated containers by pallet, not by carton."];
  const record = historicalRecord(rules);
  const batch = contentRecallMaterialBatch(record, scope, undefined, true);
  const packet = buildContentPacket({ ...batch, scope, domain: "tool", boardSequence: 1 });
  assert.ok(packet.ok);
  const answerRefs = batch.records.filter(item => item.ref.startsWith("content-answer:")).map(item => item.ref);
  const refs = [{ contentFactId: record.factId, processId: record.output.processId, answerRefs, questionRefs: [] }];
  const renderAt = (maximumChars: number) => buildTaskContentReference(packet.value, { sessionId: "fresh", turnId: "turn", maximumChars, refs });
  const whole = renderAt(12000);
  assert.ok(whole);
  for (const text of rules) assert.ok(whole.text.includes(text));
  assert.equal(whole.refs[0]?.answerRefs.length, rules.length);
  const smaller = renderAt(whole.text.length - 1);
  assert.ok(smaller);
  assert.ok(smaller.omittedAnswers > 0 && smaller.omittedAnswers < rules.length);
  assert.equal(smaller.refs[0]?.answerRefs.length, rules.length - smaller.omittedAnswers);
  for (const [i, address] of answerRefs.entries()) {
    assert.equal(smaller.refs[0]?.answerRefs.includes(address), smaller.text.includes(rules[i]!));
  }
  assert.ok(smaller.text.includes(quote) && smaller.text.includes(review));
  assert.ok(!smaller.text.includes(answerRefs.at(-1)!));
});
