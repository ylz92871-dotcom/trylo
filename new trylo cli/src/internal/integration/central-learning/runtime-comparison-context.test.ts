import assert from "node:assert/strict";
import test from "node:test";
import type { CentralCompletedOperation, CentralDeliberationRequest, CentralLearningIntentDraft, CentralRuntimeMaterial } from "../../learning/central/runtime/contracts.js";
import { buildCentralRuntimeMaterialRecord } from "../../learning/central/runtime/material-record.js";
import { CENTRAL_RUNTIME_LIMITS } from "../../learning/central/runtime/validation.js";
import { isCentralUnreadNavigationMaterial } from "../../learning/central/runtime/material-role.js";
import { buildCentralRuntimeRecord, emptyCentralRuntimeState, initialCentralRuntimeRef, lookupCentralRuntimeRecords,
  readCentralRuntimeRecords, type CentralRuntimeLookup } from "../../learning/central/runtime/records.js";
import { canonicalJson, contentHashOf } from "../../learning/control/hash.js";
import { emptyBoardState } from "../../learning/control/state.js";
import type { RewardV2Fact } from "../../learning/reward/v2-facts.js";
import { createCentralChangeView } from "./change-input.js";
import { packCentralDeliberationContext } from "./deliberation-context.js";
import { centralMaterialFromPage } from "./deliberation-material.js";
import { recallCentralComparisonContext } from "./runtime-comparison-context.js";
import { createCentralRuntimeSource } from "./runtime-source.js";
import type { createCentralRuntimeStore } from "./runtime-store.js";

const scope = "workspace:comparison-context";

type ComparisonStore = Pick<ReturnType<typeof createCentralRuntimeStore>, "lookupMany">;

function businessPage(sessionId: string, text: string, originalScope = scope, journalSequence = 2): CentralRuntimeMaterial {
  return centralMaterialFromPage({ ref: `session-address:${canonicalJson({ journalSequence, sessionId })}`,
    originalRef: `session-content:${contentHashOf([sessionId, text])}`, originalScope,
    owner: "session", origin: "user_statement", coordinate: { runId: sessionId, sequence: journalSequence },
    start: 0, end: text.length, totalChars: text.length, text, sourceHash: contentHashOf(text) });
}

function archived(materials: readonly CentralRuntimeMaterial[], outcome: CentralCompletedOperation["outcome"] = "returned") {
  const empty = emptyCentralRuntimeState(scope);
  const completed: CentralCompletedOperation = { intentId: "central:agenda", operation: { kind: "think",
    operationId: "operation:original-business-agenda", purpose: "Consider the original business conditions",
    expectedChange: "Preserve the original comparison question", sourceRefs: materials.map(row => row.ref) },
    outcome, resultRefs: outcome === "returned" ? ["result:original-business-agenda"] : [], publicResult: "Original operation receipt" };
  const first: RewardV2Fact = { ...buildCentralRuntimeRecord({ previousRef: initialCentralRuntimeRef(scope),
    state: { ...empty, completed: [completed], materials }, reason: "archive_original_business_pages", sourceRefs: [] }), sequence: 1 };
  const compacted: RewardV2Fact = { ...buildCentralRuntimeRecord({ previousRef: first.id,
    state: { ...empty, completed: [completed] }, reason: "compact_already_archived_pages", sourceRefs: [] }), sequence: 2 };
  const facts = [first, compacted], cursor = readCentralRuntimeRecords(facts, scope, 2);
  const calls: { readonly scope: string; readonly queries: readonly CentralRuntimeLookup[] }[] = [];
  const store: ComparisonStore = { async lookupMany(requestedScope, queries) {
    calls.push({ scope: requestedScope, queries });
    return lookupCentralRuntimeRecords(facts, requestedScope, 2, queries);
  } };

  return { cursor, store, calls, first, facts };
}

test("comparison context recalls the exact archived business page through a returned thought and rejects scope or identity substitutions", async () => {
  const a = businessPage("sender-a", "Duration invoice handoff: source-a.json records 24 hours; draft-a.json records {\"value\":24}.");
  const b = businessPage("receiver-b", "Duration invoice handoff: source-b.json records 1 day; draft-b.json records {\"value\":1}.");
  const history = archived([a]);
  const materials = Object.freeze([b]), before = canonicalJson(history.cursor);

  assert.deepEqual(history.cursor.state.materials, [], "the old body has genuinely left the current workset");
  assert.deepEqual(history.cursor.history.consumedSourceRefs, [], "read progress is not the candidate source");
  const recalled = await recallCentralComparisonContext({ cursor: history.cursor, materials, intent: null, store: history.store });

  assert.deepEqual(recalled, [a], "same business conditions across different real file values retain the original bytes and reference");
  assert.equal(recalled[0]!.text, a.text);
  assert.equal(history.calls.length, 1, "archive candidates use one original batch lookup");
  assert.equal(history.calls[0]!.scope, scope);
  assert.deepEqual(history.calls[0]!.queries, [{ kind: "material", ref: a.ref, factRef: history.first.id }]);
  assert.equal(canonicalJson(history.cursor), before);
  assert.deepEqual(materials, [b]);

  const foreign = archived([businessPage("foreign-a", "Duration invoice handoff: 24 hours in source-a.json.", "workspace:foreign")]);

  await assert.rejects(recallCentralComparisonContext({ cursor: foreign.cursor, materials, intent: null, store: foreign.store }),
    /source_missing|source_page_invalid/, "a semantically related foreign-scope page is not this scope's original comparison context");
  const replacement = businessPage("substituted-a", "Duration invoice handoff: source-a.json now records 25 hours.");
  const substituted: ComparisonStore = { async lookupMany() {
    return [{ status: "found", factRef: history.first.id, value: { ...replacement, ref: a.ref } }];
  } };

  await assert.rejects(recallCentralComparisonContext({ cursor: history.cursor, materials, intent: null, store: substituted }),
    /source_missing|source_page_invalid/, "a locator cannot return different source bytes under the original page identity");
});

test("comparison context ignores unrelated shells while preserving current materials and bounding only old pages", async () => {
  const a = businessPage("sender-a", "Duration invoice handoff: source-a.json records 24 hours.");
  const b = businessPage("receiver-b", "Duration invoice handoff: source-b.json records 1 day.");
  const history = archived([a]);
  const constraint: CentralRuntimeMaterial = Object.freeze({ ref: "central-runtime-constraint:pa-withdrawal", kind: "source",
    text: canonicalJson({ role: "PA_current_constraint_not_business_evidence", reason: "PA withdrew the old proposed operation" }), sourceRefs: [] });
  const catalog: CentralRuntimeMaterial = { ref: "central-business-catalog:addresses-only", kind: "source",
    text: canonicalJson({ role: "host_normal_turn_source_catalog_not_read_body", readRef: a.ref,
      preview: "Duration invoice handoff: source-a.json records 24 hours." }), sourceRefs: [a.ref] };
  const directories = Object.freeze([catalog, constraint]);

  assert.deepEqual(await recallCentralComparisonContext({ cursor: history.cursor, materials: directories, intent: null, store: history.store }), []);
  assert.equal(history.calls.length, 0, "a directory and PA constraint do not manufacture a current business page or active purpose");
  const boardPage = centralMaterialFromPage({ ref: "board:legal-catalog", originalRef: "board:legal-catalog", originalScope: scope,
    owner: "board", origin: "execution_result", coordinate: { runId: "board:legal-catalog", sequence: 0 },
    start: 0, end: 7, totalChars: 7, text: "catalog", sourceHash: contentHashOf("catalog") });
  const withProvenance = { ...boardPage, sourceRefs: [...boardPage.sourceRefs, "original:reader-appended-provenance"] };
  const domainPage = centralMaterialFromPage({ ref: "domain:compatible", originalRef: "domain:compatible", originalScope: "workspace:compatible-domain",
    owner: "domain_feedback", origin: "execution_result", coordinate: { runId: "domain:compatible", sequence: 0 },
    start: 0, end: 7, totalChars: 7, text: "catalog", sourceHash: contentHashOf("catalog") });

  assert.deepEqual(await recallCentralComparisonContext({ cursor: history.cursor, materials: [withProvenance, domainPage, constraint],
    intent: null, store: history.store }), [], "unrelated legal reader pages are not revalidated as optional business context");
  const nonBusiness = archived([withProvenance, domainPage]);

  assert.deepEqual(await recallCentralComparisonContext({ cursor: nonBusiness.cursor, materials: [b], intent: null, store: nonBusiness.store }), []);

  const unrelated = archived([businessPage("horticulture-a", "Orchid petals require violet spectrum exposure.")]);

  assert.deepEqual(await recallCentralComparisonContext({ cursor: unrelated.cursor, materials: [b, constraint], intent: null, store: unrelated.store }), [],
    "common page metadata does not establish business relevance");
  const generic = archived([businessPage("generic-a", "Read the source file and write the output file.")]);

  assert.deepEqual(await recallCentralComparisonContext({ cursor: generic.cursor,
    materials: [businessPage("generic-b", "Read the source file and write the output file.")], intent: null, store: generic.store }), [],
    "generic task verbs do not identify a comparison premise across sessions");
  const largeCurrent = businessPage("large-new-b", `Duration invoice handoff: source-b.json records 1 day. ${"current detail ".repeat(180)}`);
  const current = Object.freeze([largeCurrent, constraint]), before = canonicalJson(current);
  const recalled = await recallCentralComparisonContext({ cursor: history.cursor, materials: current, intent: null, store: history.store });

  assert.ok(largeCurrent.text.length > 2048);
  assert.deepEqual(recalled, [a], "the old-page window is independent of the existing current page and PA context");
  assert.ok(recalled.reduce((sum, row) => sum + row.text.length, 0) <= 2048);
  assert.equal(canonicalJson(current), before, "comparison recall cannot crop a current page or alter PA withdrawal");
  assert.deepEqual(directories, [catalog, constraint]);
});

test("an oversized related original stays unread until the packed read handle retrieves that exact Board page", async () => {
  const original = businessPage("old", `Confirm shipment tracking number. ${"original detail ".repeat(180)}`);
  const current = businessPage("new", "Validate shipment tracking number.");
  const history = archived([original]), before = canonicalJson(history.cursor);
  assert.ok(original.text.length > 2048 && original.text.length <= 8192);
  const recalled = await recallCentralComparisonContext({ ...history, materials: [current], intent: null });
  assert.equal(recalled.length, 1);
  const navigation = recalled[0]!;
  assert.ok(isCentralUnreadNavigationMaterial(navigation));
  assert.ok(navigation.text.length <= 2048 && !navigation.text.includes("original detail"));
  assert.deepEqual(navigation.sourceRefs, [original.ref]);
  const address = JSON.parse(navigation.text);
  assert.equal(address.readRef, original.ref);
  assert.equal(address.sourceHash, contentHashOf(original.text));
  assert.equal(address.totalChars, original.text.length);

  const request: CentralDeliberationRequest = { schemaVersion: 1, scope, budgetId: "budget:comparison",
    configuration: { schemaVersion: 1, configurationRef: "config:comparison", authorizationRef: "auth:comparison",
      allowance: { schemaVersion: 2, unit: "total_model_tokens", maxTokens: 10000, maxCalls: 1, maxSteps: 1, maxPromptChars: 7000 } },
    boardSequence: 2, resources: { boardSequence: 2, budgetId: "budget:comparison", limits: { tokens: 10000, calls: 1, steps: 1 },
      occupied: { tokens: 0, calls: 0, steps: 0 }, available: { tokens: 10000, calls: 1, steps: 1 }, status: "available", holdReason: null },
    stateRef: "state:comparison", state: history.cursor.state, opportunities: [], organization: [], materials: [current, navigation],
    operation: { kind: "think", operationId: "operation:compare", purpose: "Inspect the current business condition.",
      expectedChange: "Reconsider a related earlier premise.", sourceRefs: [current.ref] } };
  const packed = packCentralDeliberationContext(request, value => JSON.stringify(createCentralChangeView(value).view).length <= 7000);
  const { dictionary, view } = createCentralChangeView(packed);
  const read = dictionary.entries.find(row => row.kind === "read" && row.ref === original.ref);
  assert.ok(read && JSON.stringify(view).includes(read.handle));
  assert.ok(!dictionary.entries.some(row => row.kind === "source" && row.ref === original.ref));
  assert.equal(dictionary.citation(read.handle, "original detail"), undefined);
  const readRef = dictionary.read(read.handle);
  assert.equal(readRef, original.ref);
  const state = { ...emptyBoardState(), sequence: 2, rewardV2Facts: history.facts };
  const reader = createCentralRuntimeSource({ scope, boardRoot: "unused", enabled: () => true, ports: [],
    board: { async load() { return { ok: true, state, generation: 1 }; } } });
  const signal = new AbortController().signal;
  assert.deepEqual(await reader.read(scope, [readRef], 8192, signal), [original]);
  await assert.rejects(reader.read("workspace:other", [readRef], 8192, signal), /scope/);
  assert.equal(history.calls.length, 1);
  assert.equal(canonicalJson(history.cursor), before);
});

test("a related cross-session original outranks an unrelated same-session page within the original window", async () => {
  const current = businessPage("current", "Validate shipment tracking number.", scope, 3);
  const unrelated = businessPage("current", "Orchid petals require violet spectrum exposure. ".repeat(22));
  const related = businessPage("previous", "Validate shipment tracking number. ".repeat(17));
  assert.ok(Math.max(unrelated.text.length, related.text.length) <= 2048 && unrelated.text.length + related.text.length > 2048);
  const history = archived([unrelated, related]);
  assert.deepEqual(await recallCentralComparisonContext({ ...history, materials: [current], intent: null }), [related]);
  assert.equal(history.calls.length, 1);
});

test("comparison recognizes field boundaries across casing and separators without rewriting the original", async () => {
  const current = businessPage("new", "复核 shipmentTrackingNumber 与 APIStatus");
  const related = businessPage("old", "Confirm shipment_tracking_number and api_status.");
  const history = archived([related]);
  assert.deepEqual(await recallCentralComparisonContext({ ...history, materials: [current], intent: null }), [related]);
});

test("a selected new thought recalls a related original after every earlier thought failed without changing their receipts", async () => {
  const a = businessPage("sender-a", "Duration invoice handoff: source-a.json records 24 hours; draft-a.json records {\"value\":24}.");
  const b = businessPage("receiver-b", "Duration invoice handoff: source-b.json records 1 day; draft-b.json records {\"value\":1}.");
  const e = businessPage("receiver-e", "Duration invoice handoff: source-e.json records 2 days; the receiver requires numeric seconds.");
  const empty = emptyCentralRuntimeState(scope);
  const failed: CentralCompletedOperation[] = [a, b, b].map((material, index) => ({ intentId: "central:agenda",
    operation: { kind: "think", operationId: `operation:failed-comparison-${index}`, purpose: `Consider original handoff ${index}`,
      expectedChange: `Compare original duration conditions ${index}`, sourceRefs: [material.ref] },
    outcome: "failed", resultRefs: [], publicResult: "Original computation failed; no confirmed model consideration" }));
  const original: RewardV2Fact = { ...buildCentralRuntimeRecord({ previousRef: initialCentralRuntimeRef(scope),
    state: { ...empty, completed: failed, materials: [a, b] }, reason: "failed_original_thoughts", sourceRefs: [] }), sequence: 1 };
  const compacted: RewardV2Fact = { ...buildCentralRuntimeRecord({ previousRef: original.id,
    state: { ...empty, completed: failed, materials: [b] }, reason: "compact_original_a_only", sourceRefs: [] }), sequence: 2 };
  const facts = [original, compacted], cursor = readCentralRuntimeRecords(facts, scope, 2), before = canonicalJson(cursor);
  const calls: CentralRuntimeLookup[][] = [];
  const store: ComparisonStore = { async lookupMany(requestedScope, queries) {
    assert.equal(requestedScope, scope);
    calls.push([...queries]);
    return lookupCentralRuntimeRecords(facts, requestedScope, 2, queries);
  } };

  assert.deepEqual(cursor.state.materials, [b]);
  assert.equal(cursor.state.completed.every(row => row.outcome === "failed"), true);
  const recalled = await recallCentralComparisonContext({ cursor, materials: Object.freeze([e]), intent: null, store });

  assert.deepEqual(recalled, [a], "semantic comparison recovers exact old A; current working-set B need not consume the old-page window");
  assert.deepEqual(calls, [[{ kind: "material", ref: a.ref, factRef: original.id }]]);
  assert.deepEqual(cursor.history.consumedSourceRefs, []);
  assert.deepEqual(cursor.history.consideredSourceRefs, []);
  assert.equal(canonicalJson(cursor), before, "archive lookup cannot change failure, consumption, operation identity or agenda state");
});

function purpose(id: string, goal: string, refs: readonly string[]): CentralLearningIntentDraft {
  return { intentId: id, subject: { plane: "central", questionRef: "question:" + id }, goal, conditions: [], residual: [],
    knowledge: [], commitment: { purpose: goal, assumptions: [], reconsiderWhen: [] }, sourceRefs: refs,
    rationale: "Prior task", revisionReason: "Inspected the original source",
    continuation: { kind: "ended", goalState: "answered", reason: "Recorded the example" } };
}

function deepArchive(pages: readonly CentralRuntimeMaterial[], intents: readonly CentralLearningIntentDraft[],
  retained: readonly CentralLearningIntentDraft[] = []) {
  const empty = emptyCentralRuntimeState(scope);
  const original = { ...buildCentralRuntimeRecord({ previousRef: initialCentralRuntimeRef(scope),
    state: { ...empty, intents, materials: pages }, reason: "retain_sources", sourceRefs: [] }), sequence: 1 };
  const compacted = { ...buildCentralRuntimeRecord({ previousRef: original.id,
    state: { ...empty, intents: retained }, reason: "release_ended_purposes", sourceRefs: [] }), sequence: 2 };
  const intervening = Array.from({ length: 600 }, (_, index) => businessPage("other-" + index, "Validate orchid pollen."));
  const facts = [original, compacted, ...intervening.map((page, index) =>
    ({ ...buildCentralRuntimeMaterialRecord(scope, page), sequence: index + 3 }))];
  const cursor = readCentralRuntimeRecords(facts, scope, facts.length);
  const calls: CentralRuntimeLookup[][] = [];
  const store: ComparisonStore = { async lookupMany(requestedScope, queries) {
    assert.equal(requestedScope, scope);
    calls.push([...queries]);
    return lookupCentralRuntimeRecords(facts, scope, facts.length, queries);
  } };

  return { cursor, original, calls, store };
}

test("a compacted purpose locates its original across 600 newer pages in one bounded retrieval", async t => {
  const goal = "Normalize shipment_tracking_number";
  const original = businessPage("previous", goal);
  const unrelated = businessPage("other", "Humidity during seed germination");
  const current = businessPage("now", "Normalize shipmentTrackingNumber");
  const closed = purpose("original", goal, [original.ref, unrelated.ref]);
  const archived = deepArchive([original, unrelated], [closed]);
  const before = canonicalJson(archived.cursor);
  const result = await recallCentralComparisonContext({ ...archived, intent: null, materials: [current] });
  const [batch] = archived.calls;
  t.diagnostic(`intervening=600 batches=${archived.calls.length} reads=${batch?.length} matches=${result.length}`);

  assert.deepEqual(result.map(row => row.ref), [original.ref], "the goal locates candidates but the original page still has to match");
  assert.equal(archived.calls.length, 1);
  assert.ok(batch && batch.length <= CENTRAL_RUNTIME_LIMITS.materials);
  assert.ok(batch.some(row => row.kind === "material" && row.ref === original.ref && row.factRef === archived.original.id));
  assert.equal(new Set(batch.map(row => canonicalJson(row))).size, batch.length);
  assert.deepEqual(result[0], original);
  assert.ok(result.reduce((size, row) => size + row.text.length, 0) <= 2048);
  assert.equal(canonicalJson(archived.cursor), before);

  const substituted: ComparisonStore = { async lookupMany(requestedScope, queries) {
    const values = await archived.store.lookupMany(requestedScope, queries);
    return values.map((row, i) => row.status === "found" && queries[i]?.factRef === archived.original.id
      ? { ...row, factRef: "different-archive" } : row);
  } };
  await assert.rejects(recallCentralComparisonContext({ cursor: archived.cursor, store: substituted,
    intent: null, materials: [current] }), /central_runtime_source_missing/);
});

test("a live condition, original subject or shared source finds prior work without importing withdrawn or stale goals", async () => {
  const matching = "Offset reconciliation";
  const common = businessPage("original-requirement", "Work from this retained task");
  const condition = businessPage("condition", matching), subject = businessPage("subject", matching);
  const shared = businessPage("shared", matching), withdrawn = businessPage("withdrawn", matching);
  const resumed = businessPage("resumed", matching), unlinked = businessPage("unlinked", matching);
  const eligible = [condition, subject, shared], ineligible = [withdrawn, resumed, unlinked];
  const originalSubject = purpose("original-subject", "Legacy processing", [subject.ref]);
  const reopened = purpose("reopened", matching, [resumed.ref]);
  const archive = deepArchive([...eligible, ...ineligible, common], [
    purpose("condition", matching, [condition.ref]), originalSubject,
    purpose("shared", "Legacy processing", [common.ref, shared.ref]),
    { ...purpose("retired", matching, [withdrawn.ref]), continuation: { kind: "ended", goalState: "withdrawn", reason: "Cancelled" } },
    reopened, purpose("unlinked", "Legacy processing", [unlinked.ref]),
  ], [{ ...reopened, sourceRefs: [], goal: "New assignment", continuation: { kind: "open" } }]);
  const intent: CentralLearningIntentDraft = { ...purpose("next", "Verify ledger", [common.ref]), subject: originalSubject.subject,
    conditions: [matching], continuation: { kind: "open" } };
  const result = await recallCentralComparisonContext({ ...archive, materials: [], intent });

  assert.equal(archive.calls.length, 1);
  assert.ok(archive.calls[0]!.length <= CENTRAL_RUNTIME_LIMITS.materials);
  const lookedUp = new Set(archive.calls[0]!.flatMap(row => row.kind === "material" ? [row.ref] : []));
  assert.ok(eligible.every(page => lookedUp.has(page.ref)));
  assert.ok(ineligible.every(page => !lookedUp.has(page.ref)));
  assert.ok(result.length > 0 && result.every(row => eligible.some(page => page.ref === row.ref)));
  assert.ok(result.reduce((size, row) => size + row.text.length, 0) <= 2048);
});
