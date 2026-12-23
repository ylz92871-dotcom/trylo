import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { testScratchPath } from "../../testing/scratch.js";
import { withBoardWriter } from "../../adapters/learning-store/file-event-store.js";
import { buildContentPacket } from "../../learning/central/content/material.js";
import { compileContentProcess } from "../../learning/central/content/process.js";
import { buildContentRecord } from "./records.js";
import { createAutomaticBoardContentSource } from "./sources/board.js";
import { buildTaskContentReference } from "./task-reference.js";

const scope = "project:archive", ref = "note:pack", other = "note:preview";
const result = "Attach the signed digest to the archive";
const binding = "Use the binary for this platform";
const issuedAt = "2026-12-12T08:00:00Z";

function historicalApplication() {
  const records = [ref, other].map((id, sequence) => ({ ref: id, runId: "run", sequence, scope,
    origin: "user_statement" as const, text: id === ref ? result : "Print the preview catalog" }));
  const packet = buildContentPacket({ scope, domain: "tool", boardSequence: 0, records, answers: [], materials: [],
    requirements: records.map(row => ({ id: "requirement:" + row.sequence, requirement: row.text, answerRequirement: row.text,
      conditions: row.ref === ref ? ["mode=release", "channel=public"] : ["mode=preview"], sourceRefs: [row.ref] })) });
  assert.ok(packet.ok);
  const output = compileContentProcess(packet.value, JSON.stringify({ schemaVersion: 1, knowledge: [],
    applications: [{ id: "digest", result, conditions: "Archive", binding, requirementRefs: [ref],
      answerRefs: [ref], citations: [{ evidenceRef: ref, quote: result }] }], relations: [], preparations: [] }),
  JSON.stringify({ schemaVersion: 1, assessments: [], comparisons: [], selectedRelationId: null,
    recommendation: { kind: "undetermined", reason: "Review signature validity.", citations: [] } }));
  assert.ok(output.ok);
  return { fact: buildContentRecord(packet.value, output.value), processId: output.value.processId };
}

async function lookup(taskPurpose: string, semantic = false) {
  const { fact, processId } = historicalApplication();
  const root = await mkdtemp(testScratchPath("reference-application-"));
  try {
    const state = await withBoardWriter(root, async store => {
      assert.ok((await store.apply({ type: "record_reward_v2_fact", commandId: "save", expectedSequence: 0, issuedAt, fact })).ok);
      return store.load();
    });
    assert.ok(state.ok);
    const source = createAutomaticBoardContentSource({ board: { load: async () => state }, scope, domain: "tool",
      enabled: () => true, purpose: "automatic", taskPurpose,
      ...(semantic ? { recall: { recall: async ({ candidates }) => candidates.map(row => row.id) } } : {}) });
    const read = await source.readTaskReferences(new AbortController().signal);
    assert.ok(read.ok);
    const { batch, coverage } = read.value;
    const packet = buildContentPacket({ ...batch, scope, domain: "tool", boardSequence: 1 });
    assert.ok(packet.ok);
    const answerRefs = batch.records.filter(row => row.ref.startsWith("content-answer:")).map(row => row.ref);
    const render = (maximumChars: number) => buildTaskContentReference(packet.value, { sessionId: "new", turnId: "work",
      maximumChars, refs: [{ contentFactId: fact.id, processId, answerRefs, questionRefs: [] }] });
    return { render, batch, selected: coverage.selectedCandidates };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("a broad inferred application cannot erase the user's original field restrictions", async () => {
  for (const semantic of [false, true]) {
    for (const task of ["Build archive mode=preview channel=public", "Build archive mode=release",
      "Build archive mode=release channel=internal"]) assert.deepEqual((await lookup(task, semantic)).selected, []);
  }
});

const eligible = "Build archive mode=release channel=public";

test("only requirements sharing the application's original source travel with the answer", async () => {
  const { render, selected, batch } = await lookup(eligible);
  assert.equal(selected.length, 1);
  const full = render(12000);
  assert.ok(full);
  for (const value of [result, binding, ref, "mode=release", "channel=public", "Review signature validity."]) {
    assert.ok(full.text.includes(value), value);
  }
  assert.ok(!full.text.includes("mode=preview"));
  assert.equal(full.refs[0]?.answerRefs.length, 1);
  assert.ok(batch.records.some(row => row.ref.startsWith("content-process:") && row.text.includes(result)));
  assert.equal(render(full.text.length)?.text, full.text);
});

test("an omitted answer cannot reappear through the review's copy of that application", async () => {
  const { render } = await lookup(eligible);
  const whole = render(12000);
  assert.ok(whole);
  const partial = render(whole.text.length - 1);
  assert.ok(partial);
  assert.equal(partial.omittedAnswers, 1);
  assert.equal(partial.refs[0]?.answerRefs.length, 0);
  assert.ok(!partial.text.includes(result));
  assert.ok(!partial.text.includes(binding));
  assert.ok(partial.text.includes("Review signature validity."));
  assert.ok(partial.text.includes("deferredApplications"));
});
