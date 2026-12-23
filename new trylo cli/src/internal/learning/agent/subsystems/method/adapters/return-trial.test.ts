import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import test from "node:test";
import { testScratchPath } from "../../../../../testing/scratch.js";
import type { MethodCard } from "../domain/contracts.js";
import { nicheOf } from "../domain/niche.js";
import { createMethodBoard } from "../orchestration/board.js";
import { createExperienceRuntime } from "../orchestration/experience-runtime.js";
import { createMethodBoardWriter } from "./board-writer.js";
import { createExperienceStore } from "./experience-store.js";

const now = () => "2026-12-12T01:00:00.000Z";
const context = { taskId: "open", opportunityId: "extract", situation: "Read the table", features: { kind: "table" } };
const tools = ["read_file"];

async function setup(t: test.TestContext) {
  const root = await mkdtemp(testScratchPath("method-return-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const writer = createMethodBoardWriter(root);
  const store = createExperienceStore(root, now);
  let ordinal = 0;

  async function admit(id: string, scope: "registered" | "automatic" = "registered", hint = id) {
    const card: MethodCard = { schemaVersion: 1, hint, labels: [], appliesWhen: { tools },
      lineage: { createdFrom: { turnId: id, beat: 1, reason: "containment" } } };
    const result = await writer.commitCard({ card, versionId: id, nicheId: nicheOf(card), proposalId: "p-" + id,
      evidenceId: "ev-" + id, writeId: id, sample: id, observedAt: now() });
    assert.ok(result.ok);
    if (scope === "automatic") return;
    await store.append(state => ({ kind: "scope", versionId: id, factId: "scope-" + id, sequence: state.sequence + 1,
      description: "table source", hypothesis: { id: "h-" + id, versionId: id, scopeId: "base",
        proposedSequence: state.sequence, predicate: { all: [{ feature: "kind", value: "table" }], exclude: [] } } }));
  }

  async function history(id: string, outcomes: string) {
    for (const sign of outcomes) {
      const stamp = "event-" + ++ordinal;
      const result = await writer.recordAccount({ evidenceId: stamp, writeId: stamp, observedAt: now(),
        proposalId: "p-" + id, outcome: sign === "+" ? "supports" : "counterexamples", samples: [] });
      assert.ok(result.ok);
    }
  }

  async function legacy() {
    const board = createMethodBoard({ archive: createMethodBoardWriter(root), now, emit() {} });
    const slot = await board.requestSlot({ turnId: "fresh", beat: 1, toolNames: tools });
    return slot?.receipts.map(row => row.versionId) ?? [];
  }

  const runtime = createExperienceRuntime({ store, emit() {}, correct: async () => {}, revise: async () => {} });
  const selected = async () => (await runtime.context(context)).map(item => item.versionId);
  return { admit, history, legacy, runtime, selected, store, writer };
}

test("a current user instruction follows the selected method through delivery and expires on task change", async t => {
  const { admit, history, runtime, selected } = await setup(t);
  await admit("a", "registered", "Inspect avro metadata before reading.");
  await admit("b", "registered", "Inspect parquet metadata before reading.");
  await history("a", "++-+");
  const names = [...tools, "method_context"];
  const cue = "Use parquet, not avro.";
  await runtime.slot(context.taskId, names, cue, 1);
  assert.deepEqual(await selected(), ["b"]);
  assert.equal((await runtime.slot(context.taskId, names, cue, 1))?.receipts[0]?.versionId, "b");
  assert.equal((await runtime.slot(context.taskId, names, "Avoid parquet.", 2))?.receipts.length ?? 0, 0);
  assert.deepEqual(await selected(), ["a"]);
  assert.deepEqual((await runtime.context({ ...context, taskId: "elsewhere" })).map(x => x.versionId), ["a"]);
});

test("an explicit conflict can veto a single ordinary method, without using a stale cue or model-written situation", async t => {
  const { admit, runtime, selected } = await setup(t);
  await admit("a", "registered", "Inspect avro metadata.");
  await runtime.slot(context.taskId, [...tools, "method_context"], "Do not use avro.", 5);
  assert.deepEqual(await selected(), []);
  assert.equal((await runtime.context({ ...context, taskId: "other", situation: "Do not use avro." })).length, 1);
});

test("recent contradictions stop a long winning streak and a new support can retry after a long losing streak", async t => {
  const { admit, history, legacy, store } = await setup(t);
  await admit("ascending");
  await history("ascending", "+++++--");
  assert.deepEqual(await legacy(), []);
  await history("ascending", "------");
  assert.deepEqual(await legacy(), []);
  await history("ascending", "+");
  assert.deepEqual(await legacy(), ["ascending"]);
  const item = (await store.load()).variants[0]!;
  assert.equal(item.ledger.supports, 6);
  assert.equal(item.ledger.counterexamples, 8);
  await history("ascending", "-");
  assert.deepEqual(await legacy(), []);
});

test("a sleeping source needs a deliberate trial in context until fresh support arrives", async t => {
  const { admit, history, runtime, selected } = await setup(t);
  await admit("descending");
  await history("descending", "----");
  assert.deepEqual(await selected(), []);
  assert.equal((await runtime.context(context, { versionId: "descending", scopeId: "base" })).length, 1);
  await history("descending", "+");
  assert.deepEqual(await selected(), ["descending"]);
});

test("the locked adoption check rejects a source contradicted after its selection", async t => {
  const { admit, history, runtime, selected, writer } = await setup(t);
  await admit("ascending");
  assert.deepEqual(await selected(), ["ascending"]);
  const sent = await runtime.slot(context.taskId, [...tools, "method_context"]);
  assert.equal(sent?.receipts[0]?.versionId, "ascending");
  assert.ok((await writer.recordUse({ exposureId: "open:1", writeId: "open:1", requestId: "req",
    versionId: "ascending", proposalId: "p-ascending", turnId: context.taskId, observedAt: now(), beat: 1,
    scope: "base", binding: { context } })).ok);
  await history("ascending", "--");
  await assert.rejects(runtime.decide({ action: "adopt", versionId: "ascending", scopeId: "base",
    reason: "Chronological order" }), /method_decision_unbound/);
  assert.equal((await runtime.slot(context.taskId, [...tools, "method_context"]))?.receipts.length ?? 0, 0);
});

test("a new supporting observation resolves competing source versions even when their states stay active", async t => {
  const { admit, history, selected, legacy } = await setup(t);
  await admit("ascending");
  await admit("descending");
  await history("ascending", "++++-");
  await history("descending", "+");
  assert.deepEqual(await legacy(), ["descending"]);
  assert.deepEqual(await selected(), ["descending"]);
  await history("ascending", "+");
  assert.deepEqual(await selected(), ["ascending"]);
  assert.deepEqual(await legacy(), ["ascending"]);
  await history("ascending", "-");
  assert.deepEqual(await selected(), ["descending"]);
  assert.deepEqual(await legacy(), ["descending"]);
});

test("per-version legacy onboarding flags cannot hide an accounted conflict", async t => {
  const { admit, history, runtime, store } = await setup(t);
  await admit("ascending", "automatic");
  await admit("descending", "automatic");
  await history("ascending", "++-");
  await history("descending", "+");
  await runtime.catalog();
  const view = await store.load();
  const features = Object.fromEntries(view.facts.flatMap(fact => fact.kind === "scope" ?
    fact.hypothesis.predicate.all.map(literal => [literal.feature, literal.value]) : []));
  assert.equal(Object.keys(features).length, 2);
  const selected = await runtime.context({ ...context, features });
  assert.deepEqual(selected.map(item => item.versionId), ["descending"]);
});

test("a later failed challenger gives one previously supported peer a bounded retry", async t => {
  const { admit, history, selected, legacy, writer } = await setup(t);
  for (const id of ["ascending", "descending", "untried"]) await admit(id);
  await history("ascending", "+-");
  assert.deepEqual(await legacy(), []);
  await history("descending", "-");
  assert.deepEqual(await legacy(), ["ascending"]);
  assert.deepEqual(await selected(), ["ascending"]);

  for (let i = 1; i <= 3; i++) {
    const exposureId = "read-" + i;
    assert.ok((await writer.recordUse({ exposureId, writeId: exposureId, requestId: exposureId,
      versionId: "ascending", proposalId: "p-ascending", turnId: "prior-" + i, observedAt: now(), beat: 1, scope: "base" })).ok);
  }
  assert.deepEqual(await legacy(), []);
  assert.deepEqual(await selected(), []);
  await history("descending", "+");
  assert.deepEqual(await legacy(), ["descending"]);
  assert.deepEqual(await selected(), ["descending"]);
});

test("counterevidence is directional and never creates support or revives a sleeping peer", async t => {
  const { admit, history, legacy } = await setup(t);
  for (const id of ["ascending", "descending", "untried"]) await admit(id);
  await history("descending", "-");
  await history("ascending", "+-");
  assert.deepEqual(await legacy(), []);
  await history("ascending", "-");
  await history("descending", "-");
  assert.deepEqual(await legacy(), ["untried"]);
});

test("recording the current trial does not revoke its own adoption window", async t => {
  const { admit, history, selected, runtime, writer } = await setup(t);
  for (const id of ["ascending", "descending", "untried"]) await admit(id);
  await history("ascending", "+-");
  await history("descending", "-");
  for (const task of ["one", "two"]) {
    assert.ok((await writer.recordUse({ exposureId: task, writeId: task, requestId: task,
      versionId: "ascending", proposalId: "p-ascending", turnId: task, observedAt: now(), beat: 1, scope: "base" })).ok);
  }
  assert.deepEqual(await selected(), ["ascending"]);
  const slot = await runtime.slot(context.taskId, [...tools, "method_context"]);
  assert.equal(slot?.receipts[0]?.versionId, "ascending");
  assert.ok((await writer.recordUse({ exposureId: "open:1", writeId: "open:1", requestId: "request",
    versionId: "ascending", proposalId: "p-ascending", turnId: context.taskId, observedAt: now(), beat: 1,
    scope: "base", binding: { context } })).ok);
  await runtime.decide({ action: "adopt", versionId: "ascending", scopeId: "base", reason: "Check order" });
  assert.deepEqual(await runtime.context({ ...context, taskId: "another" }), []);
});
