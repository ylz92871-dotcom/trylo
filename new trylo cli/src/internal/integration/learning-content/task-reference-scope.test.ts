import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { testScratchPath } from "../../testing/scratch.js";
import { createNdjsonSessionStore } from "../../adapters/session-store/ndjson.js";
import { withBoardWriter } from "../../adapters/learning-store/file-event-store.js";
import { buildContentPacket } from "../../learning/central/content/material.js";
import { compileContentProcess } from "../../learning/central/content/process.js";
import { buildContentRecord } from "./records.js";
import { createNormalTaskContentRuntime } from "./task-runtime.js";
import { createAutomaticBoardContentSource } from "./sources/board.js";
import { taskRecall, type RecallEntry } from "./sources/board-recall.js";

const scope = "repo:packaging", at = "2026-12-12T08:00:00Z", signal = new AbortController().signal;

function card(id: string, condition: string, claim = "Include checksum in archive"): RecallEntry {
  return { description: { id, kind: "public_content", subsystem: "tool", sequence: 1, active: false,
    description: claim, descriptionOmittedChars: 0, sourceRefs: [id] },
    fields: { conditions: [condition], claims: [claim] } };
}

const selected = (cards: readonly RecallEntry[], task: string, mode: "local" | "semantic" = "local") =>
  taskRecall(cards, task, mode).ranked.map(row => row.id);

test("a shared project or field is insufficient when the purpose is absent, different or negated", () => {
  const cards = [card("client", "云桥项目 图册 外部审阅", "图册加水印"), card("print", "云桥项目 图册 印厂打样", "图册保留出血")];
  assert.deepEqual(selected(cards, "云桥项目，图册用于内部讨论。"), []);
  assert.deepEqual(selected(cards, "云桥项目 图册"), []);
  assert.deepEqual(selected(cards, "云桥项目图册不要做外部审阅，交印厂打样。"), ["print"]);
  assert.deepEqual(selected(cards, "云桥项目图册用于外部审阅。"), ["client"]);
  assert.deepEqual(selected(cards, "Different wording", "semantic"), ["client", "print"]);
});

test("quoted and colon scalar values match across notation without conflating missing, conflicting or denied scope", () => {
  const cards = [card("EU", "region=eu-west"), card("AU", "region=au")];
  assert.deepEqual(selected(cards, 'Package archive with {"region":"eu-west"}'), ["EU"]);
  assert.deepEqual(selected(cards, "Archive region: au."), ["AU"]);
  assert.deepEqual(selected(cards, "Archive region=au, region=eu-west"), []);
  assert.deepEqual(selected(cards, "Archive without region=au"), []);
  assert.deepEqual(selected(cards, "Render poster region=au"), []);
  assert.deepEqual(selected(cards, "Archive region=au", "semantic"), ["AU"]);
  assert.deepEqual(selected([card("x", "环境：内测")], "Archive 环境=正式"), []);
  const label = card("venue", "舞台验收 区域：北厅", "导出清单");
  assert.deepEqual(selected([label], "舞台验收，区域=南厅，请导出清单"), []);
  assert.deepEqual(selected([label], "舞台验收，请导出清单"), []);
  assert.deepEqual(selected([label], "任务：舞台验收，区域=北厅，请导出清单"), ["venue"]);
});

test("one record with incompatible scopes cannot authorize its other answer", () => {
  const entry = { ...card("two", ""), fields: { claims: ["Build archive", "Publish archive"], conditions: ["stage=test", "stage=live"] } };
  assert.deepEqual(selected([entry], "Build archive stage=test"), []);
});

test("explicit purpose restrictions are distinct from generic words in the requested result", () => {
  const cards = [card("public", "Only for public distribution"), card("staff", "Only for internal review")];
  assert.deepEqual(selected(cards, "Package archive for internal review"), ["staff"]);
  assert.deepEqual(selected(cards, "Package archive"), []);
  assert.deepEqual(selected(cards, "Package archive for public distribution"), ["public"]);
});

test("prose scope, a changed purpose with the same scalar, and a separate positive line", () => {
  const local = card("watermark", "仅在发给客户时使用", "在图册加水印");
  assert.deepEqual(selected([local], "这批图册发给印厂。"), []);
  assert.deepEqual(selected([local], "别发给印厂\n这批图册发给客户。"), ["watermark"]);
  const restricted = card("release", "production builds only.");
  assert.deepEqual(selected([restricted], "Archive for development builds"), []);
  assert.deepEqual(selected([restricted], "Prepare archive for production builds"), ["release"]);
  const bound = card("bank", "银行对账 区域=西区", "费用表另加附件");
  assert.deepEqual(selected([bound], "出费用表，区域=西区，给经理汇报"), []);
  assert.deepEqual(selected([bound], "出费用表，区域=西区，用于银行对账"), ["bank"]);
});

test("prose examples are alternatives, and source addresses in explanatory text are not required fields", () => {
  const archive = card("tracking", "同一批次、同一台扫描仪的档案（地图、信件、图纸）；借调档案除外。",
    "扫描档案按盒编号，按顺序编制索引。");
  const notes = { ...archive, fields: { ...archive.fields!,
    conditions: [...archive.fields!.conditions, "范围：本季约定；仅限 memo:Q17 所述原件（set:north-1），不得替代借调流程。"] } };
  assert.deepEqual(selected([notes], "扫描仪上这批地图，按什么规则编制档案索引？"), ["tracking"]);
  assert.deepEqual(selected([notes], "安排明天的出场顺序。"), []);
  assert.deepEqual(selected([archive], "借调档案的地图也用扫描仪，怎样编制索引？"), []);
  const source = card("map", "范围:city-west 新签收地图，含海图和路网图；仅限ref:M23正文。", "地图编制时标记来源");
  assert.deepEqual(selected([source], "新签收的海图也要标记来源吗？"), ["map"]);
});

test("explicit declarations survive a prose introduction and small labels do not match inside other words", () => {
  const cards = [card("EU", "For signed archive bundles, region=eu"), card("A", "A only")];
  assert.deepEqual(selected(cards, "Prepare signed archive for Canada region=au"), []);
  assert.deepEqual(selected(cards, "Prepare signed archive for A region=eu"), ["EU", "A"]);
});

test("an application-only result cannot leak through its shared subject after a field change", async () => {
  const ref = "source:request", text = "Archive with checksum";
  const packet = buildContentPacket({ scope, domain: "tool", boardSequence: 0,
    records: [{ ref, runId: ref, sequence: 0, scope, origin: "user_statement", text }],
    requirements: [{ id: ref, requirement: text, conditions: ["mode=release"], answerRequirement: text, sourceRefs: [ref] }],
    answers: [], materials: [] });
  assert.ok(packet.ok);
  const output = compileContentProcess(packet.value, JSON.stringify({ schemaVersion: 1,
    knowledge: [], applications: [{ id: "checksum", result: text, conditions: "mode=release", binding: "original target",
      requirementRefs: [ref], answerRefs: [ref], citations: [{ evidenceRef: ref, quote: text }] }], relations: [], preparations: [] }),
    JSON.stringify({ schemaVersion: 1, assessments: [], comparisons: [], selectedRelationId: null,
      recommendation: { kind: "undetermined", reason: "Not evaluated.", citations: [] } }));
  assert.ok(output.ok);
  const fact = buildContentRecord(packet.value, output.value);
  const root = await mkdtemp(testScratchPath("application-scope-"));
  try {
    const state = await withBoardWriter(root, async store => {
      const saved = await store.apply({ type: "record_reward_v2_fact", commandId: "save", expectedSequence: 0, issuedAt: at, fact });
      assert.ok(saved.ok);
      return store.load();
    });
    assert.ok(state.ok);
    for (const [mode, expected] of [["preview", []], ["release", [fact.id]]] as const) {
      const source = createAutomaticBoardContentSource({ board: { load: async () => state }, scope, domain: "tool",
        enabled: () => true, purpose: "automatic", taskPurpose: "Build archive mode=" + mode });
      const read = await source.readTaskReferences(signal);
      assert.ok(read.ok);
      assert.deepEqual(read.value.coverage.selectedCandidates, expected);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function prior() {
  const ref = "source:sample", statement = "保留仪表原始精度", conditions = "传感器校准记录";
  const packet = buildContentPacket({ scope, domain: "tool", boardSequence: 0,
    records: [{ ref, runId: ref, sequence: 0, scope, origin: "user_statement", text: statement }],
    requirements: [{ id: ref, requirement: statement, conditions: [conditions], answerRequirement: statement, sourceRefs: [ref] }],
    answers: [], materials: [] });
  assert.ok(packet.ok);
  const output = compileContentProcess(packet.value, JSON.stringify({ schemaVersion: 1,
    knowledge: [{ id: "result", statement, conditions, citations: [{ evidenceRef: ref, quote: statement }] }],
    applications: [], relations: [], preparations: [] }), JSON.stringify({ schemaVersion: 1, assessments: [], comparisons: [],
    selectedRelationId: null, recommendation: { kind: "undetermined", reason: "Not evaluated.", citations: [] } }));
  assert.ok(output.ok);
  return buildContentRecord(packet.value, output.value);
}

test("automatic lookup considers the end of the original public user text across inline and chunked transport", async t => {
  const root = await mkdtemp(testScratchPath("reference-tail-")), boardRoot = join(root, "board");
  const session = createNdjsonSessionStore({ path: join(root, "session.ndjson") }), sessionId = "local-tail";
  try {
    const saved = await withBoardWriter(boardRoot, store => store.apply({ type: "record_reward_v2_fact",
      commandId: "save", expectedSequence: 0, issuedAt: at, fact: prior() }));
    assert.ok(saved.ok);
    assert.ok((await session.start({ sessionId, createdAt: at, fingerprint: { schemaVersion: "1",
      providerId: "local", model: "local", toolCatalogHash: "empty", workspaceId: scope } })).ok);

    const cue = "传感器校准记录";
    for (const [turnId, repeat, secrets, expected] of [
      ["inline", 1300, [], true], ["chunked", 5600, [], true], ["private", 5600, [cue], false],
    ] as const) await t.test(turnId, async () => {
      const text = "126,82,1\n".repeat(repeat) + "整理" + cue;
      assert.ok((await session.append({ type: "transcript_item", sessionId, turnId, at, payload: { kind: "user", sequence: 0, text } })).ok);
      const runtime = createNormalTaskContentRuntime({ session, sessionId, turnId, boardRoot, scope, domain: "tool",
        secrets, enabled: () => true, now: () => Date.parse(at) });
      const reference = await runtime.referenceForTask(12000, signal);
      assert.ok(reference.ok);
      assert.equal(reference.value !== undefined, expected);
      if (expected) {
        assert.ok(reference.value);
        assert.ok(reference.value.text.includes("保留仪表原始精度"));
        assert.ok(!reference.value.text.includes("126,82"));
      }
    });
  } finally {
    await session.release();
    await rm(root, { recursive: true, force: true });
  }
});
