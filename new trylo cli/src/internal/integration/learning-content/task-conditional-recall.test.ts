import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { testScratchPath } from "../../testing/scratch.js";
import { createNdjsonSessionStore } from "../../adapters/session-store/ndjson.js";
import { withBoardWriter } from "../../adapters/learning-store/file-event-store.js";
import { buildContentPacket } from "../../learning/central/content/material.js";
import { compileContentProcess } from "../../learning/central/content/process.js";
import { emptyBoardState, type BoardState } from "../../learning/control/state.js";
import { contentHashOf } from "../../learning/control/hash.js";
import { passEvidence } from "../../learning/control/fixtures.js";
import { buildContentRecord } from "./records.js";
import { createNormalTaskContentRuntime } from "./task-runtime.js";
import { createAutomaticBoardContentSource } from "./sources/board.js";
import { buildTaskContentReference, withTaskContentReference } from "./task-reference.js";

const scope = "repo:conditional", at = "2026-12-12T00:00:00Z", signal = new AbortController().signal;
const statement = "不要将模拟延时标为实测", conditions = "核对脚本生成的响应耗时与采集记录";

function product(index: number) {
  const ref = "source:" + index, text = index === 0 ? statement : "绿植浇水提醒" + index;
  const packet = buildContentPacket({ scope, domain: "tool", boardSequence: index,
    records: [{ ref, runId: ref, sequence: 0, scope, origin: "user_statement", text }],
    requirements: [{ id: ref, requirement: text, conditions: ["original"], answerRequirement: text, sourceRefs: [ref] }],
    answers: [], materials: [] });
  assert.ok(packet.ok);
  const output = compileContentProcess(packet.value, JSON.stringify({ schemaVersion: 1,
    knowledge: [{ id: "known", statement: text, conditions: index === 0 ? conditions : "盆土干燥", citations: [{ evidenceRef: ref, quote: text }] }],
    applications: [], relations: [], preparations: [] }), JSON.stringify({ schemaVersion: 1, assessments: [], comparisons: [],
    selectedRelationId: null, recommendation: { kind: "undetermined", reason: "Unverified.", citations: [] } }));
  assert.ok(output.ok);
  return buildContentRecord(packet.value, output.value);
}

test("ordinary requests select by retained conditions and abstain on reversal or unrelated input", async t => {
  const root = await mkdtemp(testScratchPath("conditional-"));
  const session = createNdjsonSessionStore({ path: join(root, "session.ndjson") });
  const boardRoot = join(root, "board"), sessionId = "conditional";
  try {
    await withBoardWriter(boardRoot, async store => {
      for (let index = 0; index <= 24; index++) {
        const saved = await store.apply({ type: "record_reward_v2_fact", commandId: "save:" + index, issuedAt: at,
          expectedSequence: index, fact: product(index) });
        assert.ok(saved.ok);
      }
    });
    assert.ok((await session.start({ sessionId, createdAt: at, fingerprint: {
      schemaVersion: "1", providerId: "local", model: "local", toolCatalogHash: "catalog", workspaceId: scope } })).ok);

    for (const [turnId, text, expected] of [
      ["literal", statement, true], ["rewrite", "查一下脚本生成的响应耗时有没有采集记录", true],
      ["reverse", "将模拟延时标为实测", false], ["unrelated", "整理钢琴曲谱", false],
    ] as const) await t.test(turnId, async () => {
      assert.ok((await session.append({ type: "transcript_item", sessionId, turnId, at, payload: { kind: "user", sequence: 0, text } })).ok);
      const runtime = createNormalTaskContentRuntime({ session, sessionId, turnId, boardRoot, scope, domain: "collaboration",
        enabled: () => true, now: () => Date.parse(at) });
      const sent: string[] = [];
      const provider = runtime.withAutomaticReferences({ async *stream(request) {
        sent.push(request.messages.filter(row => row.role === "system").map(row => row.content).join(""));
        yield { type: "stream_start", providerId: "local", model: "local", warnings: [] };
      } }, 20000);
      for await (const event of provider.stream({ attemptId: turnId, model: "local", messages: [{ role: "user", content: text }], tools: [] }, signal)) {
        assert.equal(event.type, "stream_start");
      }
      assert.equal(sent.length, 1);
      t.diagnostic(JSON.stringify({ turnId, chars: sent[0]!.length, original: sent[0]!.includes(statement), noise: sent[0]!.includes("绿植") }));
      assert.equal(sent[0]!.includes(statement), expected);
      assert.equal(sent[0]!.includes(conditions), expected);
      assert.equal(sent[0]!.includes("绿植"), false);
      if (!expected) assert.equal(sent[0], "");
      const journal = await session.readRecords();
      assert.ok(journal.ok);
      const receipts = journal.view.records.filter(row => row.turnId === turnId
        && row.type === "execution_extension" && row.payload.owner === "learning-content");
      assert.equal(receipts.length, Number(expected));
    });
  } finally {
    await session.release();
    await rm(root, { recursive: true, force: true });
  }
});

async function assetRequest(contents: readonly Record<string, string>[], taskPurpose: string, evidence: BoardState["evidence"] = []) {
  const assets = contents.map((content, i) => ({ versionId: "v" + i, createdFromProposalId: "p" + i, content,
    kind: "prompt_patch" as const, schemaVersion: 1, contentHash: contentHashOf(content), source: "inferred" as const, scope, createdAt: at }));
  const state: BoardState = { ...emptyBoardState(), sequence: assets.length, assets, evidence,
    activations: assets.map(({ versionId }, i) => ({ activationId: "act:" + i, scope, assetKind: "prompt_patch",
      pointer: "active", versionId, boardSequence: i + 1, generation: 1 })) };
  const source = createAutomaticBoardContentSource({ board: { async load() { return { ok: true, state, generation: 0 }; } },
    scope, domain: "collaboration", purpose: "automatic", taskPurpose, maximumChars: 12000, enabled: () => true });
  const read = await source.readTaskReferences(signal);
  assert.ok(read.ok);
  const packet = buildContentPacket({ ...read.value.batch, scope, domain: "collaboration", boardSequence: state.sequence });
  assert.ok(packet.ok);
  const reference = buildTaskContentReference(packet.value, { sessionId: "asset", turnId: "turn", maximumChars: 20000 });
  const sent: string[] = [];
  const provider = withTaskContentReference({ async *stream(request) {
    sent.push(request.messages.filter(row => row.role === "system").map(row => row.content).join(""));
    yield { type: "stream_start", providerId: "local", model: "local", warnings: [] };
  } }, reference, { enabled: () => true, delivered: async () => ({ ok: true }) });
  for await (const event of provider.stream({ attemptId: "attempt", model: "local",
    messages: [{ role: "user", content: taskPurpose }], tools: [] }, signal)) assert.equal(event.type, "stream_start");
  assert.deepEqual(sent, [reference?.text ?? ""]);
  return { source, skipped: read.value.skipped, versions: reference?.artifactRefs.map(row => row.version) ?? [] };
}

test("four oversized hot assets leave room for a whole later reference and exact paging", async () => {
  const result = await assetRequest([{ hint: "Check receiver schema" },
    ...Array.from({ length: 4 }, () => ({ hint: "Check receiver schema", payload: "x".repeat(13000) }))], "Check receiver schema");
  assert.deepEqual(result.versions, ["v0"]);
  assert.equal(result.skipped?.get("asset:v4"), "capacity");
  const page = await result.source.readMaterial("v4", signal, 9000, 100);
  assert.ok(page.ok && page.value.text.includes("x".repeat(90)));
});

test("independent receipts break ties, contrary evidence and incompatible conditions stay out", async () => {
  const hint = "Compare receiver schema";
  const result = await assetRequest([{ hint }, { hint }, { hint }, { hint, conditions: "format=xml" }], hint + " format=json",
    [passEvidence("p0"), passEvidence("p2", { externalVerdict: "fail" })]);
  assert.deepEqual(result.versions, ["v0", "v1"]);
  assert.equal(result.skipped?.get("asset:v3"), "condition_mismatch");
  assert.equal(result.skipped?.get("asset:v2"), "contrary_evidence");
});

test("missing condition, explicit exception and language filler do not qualify a reference", async () => {
  const result = await assetRequest([{ hint: "Inspect archive", conditions: "format=xml" },
    { hint: "Inspect archive", exceptions: "signed archive" }, { hint: "Water the plant" }], "Inspect the signed archive");
  assert.deepEqual(result.versions, []);
  assert.deepEqual([...result.skipped!.values()], ["condition_unknown", "exception", "no_overlap"]);
});

test("opposing recommendations for the same action do not both enter a neutral request", async () => {
  const result = await assetRequest([{ hint: "Keep archive metadata" }, { hint: "Do not keep archive metadata" }], "Inspect archive metadata");
  assert.deepEqual(result.versions, []);
  assert.deepEqual([...result.skipped!.values()], ["unresolved_conflict", "unresolved_conflict"]);
});
