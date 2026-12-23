import assert from "node:assert/strict";
import test from "node:test";
import type { ProviderPort, ProviderRequest } from "../../ports/provider.js";
import { createPersonalAgentProvider } from "../../surface/cli/collaboration-parent-context.js";
import { emptyBoardState, normalizeBoardState } from "../../learning/control/state.js";
import type { BoardStore } from "../../learning/control/store-port.js";
import { reduce } from "../../learning/control/reducer.js";
import { createCollaborationControl } from "../../learning/agent/subsystems/collaboration/control/index.js";
import { createCollaborationRuntimeReceiptWriter } from "../../learning/agent/subsystems/collaboration/runtime/receipts/index.js";
import { collaborationTrialHistory, createCollaborationExperienceStore,
  type PublishExperienceInput } from "../../learning/agent/subsystems/collaboration/experience/index.js";

const scope = "workspace:next", now = () => "2026-12-12T00:00:00.000Z";
const owner = { kind: "personal_agent", experienceKey: "trylo.personal_agent.v1" } as const;
const input = { owner, context: { surface: "code" as const }, maxChars: 600 };

async function fixture() {
  let state = emptyBoardState();
  const board: Pick<BoardStore, "load" | "apply"> = {
    async load() { return { ok: true, state, generation: 0 }; },
    async apply(command) {
      const result = reduce(state, command);
      if (result.ok) state = result.state;
      return result;
    },
  };
  const control = createCollaborationControl({ board, now, ownerId: "owner:next" });
  const report = await control.report({ scope, problemKey: "allocation", report: { reportId: "report:input",
    source: { teamRunId: "team:first", taskId: "task:first", memberId: "personal_agent" },
    facts: ["The second batch consumed an older balance."], evidenceRefs: ["event:merge"] } });
  assert.ok(report.ok);
  const issueId = report.issue.issueId;
  const focus = await control.decide({ issueId, expectedRevision: report.issue.revision, decision: "focused_learning",
    reason: "Compare allocation for the next ledger.", sourceRefs: ["report:input"] });
  assert.ok(focus.ok);
  const writer = createCollaborationRuntimeReceiptWriter({ board, scope });
  const store = createCollaborationExperienceStore({ board, scope, now, recordRuntimeReceipt: writer.record });
  async function publish(patch: Partial<PublishExperienceInput> = {}) {
    const version = await store.publishExperience({ issueId, owner, familyId: "partition", practice: "Partition into disjoint batches.",
      situation: "Ledger preparation", responsibilities: ["allocate"], sourceRefs: ["report:input"], conditions: input.context,
      evaluation: { schema: "collaboration-evaluation/v1", mechanism: "Early independent starts reduce delay.",
        alternatives: [{ explanation: "Late input", discriminator: "Compare delivery time with the first dependent read." }],
        expectedObservations: [{ id: "coord.v1.dependency_ready", observation: "The producer delivers before the dependent read." }],
        reconsiderWhen: ["A downstream balance needs a previous batch."] }, ...patch });
    assert.ok(version.ok);
    return version.versionId;
  }
  function replay() {
    const restored = normalizeBoardState(JSON.parse(JSON.stringify(state)));
    assert.ok(restored);
    state = restored;
  }
  return { store, publish, replay, state: () => state, history: () => collaborationTrialHistory(state, { scope, issueId }) };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function turn(h: Fixture, turnId: string) {
  const requests: ProviderRequest[] = [];
  const provider: ProviderPort = { async *stream(request) {
    requests.push(request);
    yield { type: "text_delta", blockId: "response", text: "Synthetic response." };
  } };
  const pa = createPersonalAgentProvider({ provider, experience: h.store, scope, turnId, now, surface: "code",
    inspect: async () => ({ ok: true, state: { issues: [] }, resources: {} }), recentFacts: () => [], warn: assert.fail });
  return async (signal = new AbortController().signal) => {
    const request: ProviderRequest = { attemptId: turnId + requests.length, model: "offline", tools: [],
      messages: [{ role: "user", content: "Prepare a different ledger." }] };
    const prepared = await pa.prepareRequest?.(request, signal);
    assert.ok(prepared);
    for await (const event of pa.stream(prepared.apply(request), signal)) assert.equal(event.type, "text_delta");
    const sent = requests.at(-1)!;
    assert.deepEqual(sent.tools, []);
    return sent.messages.at(-1)!.content;
  };
}

async function respond(h: Fixture, versionId?: string, diagnosis: "practice_defect" | "context_mismatch" = "practice_defect",
  expectationId = "coord.v1.dependency_ready") {
  const dispatch = h.state().collaborationRuntimeReceipts?.at(-1);
  assert.ok(dispatch?.phase === "dispatched");
  const ref = "artifact:failed";
  const result = await h.store.recordUseFeedback({ owner, versionIds: dispatch.versionIds, usageReceiptId: dispatch.receiptId,
    receiptId: "feedback:" + dispatch.receiptId, sourceRefs: [ref], summary: "DO_NOT_INJECT_FREE_TEXT", outcome: "not_helped", recordedAt: now(),
    ...(versionId === undefined ? {} : { assessments: [{ versionId, diagnosis,
      observations: [{ expectationId, result: "contradicted", sourceRefs: [ref] }] }] }) });
  assert.ok(result.ok);
}

async function recordSupport(h: Fixture, versionId: string, round: string, result: "observed" | "unknown" = "observed") {
  await turn(h, round)();
  const use = h.state().collaborationRuntimeReceipts?.at(-1);
  assert.ok(use?.phase === "dispatched");
  const sourceRefs = ["artifact:verified-by-pa"];
  const value = await h.store.recordUseFeedback({ owner, versionIds: use.versionIds, usageReceiptId: use.receiptId,
    receiptId: "feedback:" + round, recordedAt: now(), outcome: "helped", sourceRefs, summary: "PRIVATE_NOTE",
    assessments: [{ versionId, diagnosis: "supported", observations: [{ expectationId: "coord.v1.dependency_ready", result, sourceRefs }] }] });
  assert.ok(value.ok);
}

test("one PA claim cannot displace a fresher alternative or steer the next assignment", async () => {
  const h = await fixture();
  const early = await h.publish({ practice: "Publish a signed handoff. " + "a".repeat(245) });
  await recordSupport(h, early, "first-use");
  const fresh = await h.publish({ familyId: "alternative", practice: "Use a shared serial workspace. " + "b".repeat(245) });
  h.replay();
  const sent = await turn(h, "after-one")();
  assert.match(sent, /shared serial workspace/);
  assert.doesNotMatch(sent, /signed handoff|支持观察|优先试用|PRIVATE_NOTE/);
  const discovery = await h.store.inspectExperience(input, { limit: 1 });
  assert.ok(discovery.ok);
  assert.equal(discovery.items[0]!.versionId, fresh);
  await respond(h, fresh);
  h.replay();
  const next = await h.store.prepareExperience(input);
  assert.ok(next.ok);
  assert.deepEqual(next.versionIds, [fresh]);
  const both = await h.store.inspectExperience(input);
  assert.ok(both.ok);
  assert.match(both.items.find(item => item.versionId === fresh)!.card, /做法存在反例/);
  assert.doesNotMatch(both.items.find(item => item.versionId === early)!.card, /支持观察|优先试用/);
  assert.ok(h.history().items.some(item => item.uses.some(use => use.feedback?.assessment?.diagnosis === "supported")));
});

test("warnings do not reorder trials on behalf of PA and exact matches still win", async () => {
  const h = await fixture();
  const first = await h.publish({ practice: "Choose an alternative." });
  const second = await h.publish({ familyId: "later", practice: "Use the disputed partition." });
  await turn(h, "both")();
  await respond(h, second);
  const changed = await h.store.prepareExperience(input);
  assert.ok(changed.ok);
  assert.deepEqual(changed.versionIds, [second, first]);
  assert.match(changed.text, /做法存在反例/);
  await recordSupport(h, first, "positive");
  const specific = await h.publish({ familyId: "special", practice: "Require the artifact.",
    conditions: { surface: "code", dependency: "artifact" } });
  const matched = await h.store.prepareExperience({ ...input, context: { surface: "code", dependency: "artifact" } });
  assert.ok(matched.ok);
  assert.equal(matched.versionIds[0], specific);
  const query = await h.store.inspectExperience(input, { text: "disputed", limit: 1 });
  assert.ok(query.ok);
  assert.equal(query.items[0]?.versionId, second);
});

test("show the PA what would overturn a first trial, without attaching an evaluator rationale or arbitrary claim", async () => {
  const h = await fixture();
  await h.publish();
  const sent = await turn(h, "before-feedback")();
  assert.match(sent, /A downstream balance needs a previous batch/);
  assert.doesNotMatch(sent, /Early independent starts reduce delay|Compare delivery time|coord.v1.dependency_ready/);
  const inspected = await h.store.inspectExperience(input);
  assert.ok(inspected.ok);
  assert.match(inspected.items[0]!.card, /A downstream balance needs a previous batch/);
});

test("an unknown observation cannot raise a trial above a fresher alternative", async () => {
  const h = await fixture(), first = await h.publish();
  await recordSupport(h, first, "unknown", "unknown");
  const fresh = await h.publish({ familyId: "untested", practice: "Prepare traceable inputs." });
  const next = await h.store.prepareExperience(input);
  assert.ok(next.ok);
  assert.equal(next.versionIds[0], fresh);
  assert.doesNotMatch(next.text, /支持观察/);
});

test("an isolated successful observation does not justify a preference when this practice later fails to help", async () => {
  const h = await fixture(), version = await h.publish();
  await recordSupport(h, version, "early-observation");
  await turn(h, "slow-handoff")();
  const last = h.state().collaborationRuntimeReceipts?.at(-1);
  assert.ok(last?.phase === "dispatched");
  const sourceRefs = ["trace:late"];
  const feedback = await h.store.recordUseFeedback({ owner, usageReceiptId: last.receiptId, versionIds: [version],
    receiptId: "feedback:late", recordedAt: now(), outcome: "not_helped", sourceRefs, summary: "Arrived, but cost more than solo.",
    assessments: [{ versionId: version, diagnosis: "supported",
      observations: [{ expectationId: "coord.v1.dependency_ready", result: "observed", sourceRefs }] }] });
  assert.ok(feedback.ok);
  const other = await h.publish({ familyId: "other", practice: "Check the input locally." });
  const selection = await h.store.prepareExperience(input);
  assert.ok(selection.ok);
  assert.equal(selection.versionIds[0], other);
  assert.doesNotMatch(selection.text, /支持观察|做法存在反例/);
  assert.match(selection.text, /未见帮助/);
});

test("a large reconsideration clause cannot push out a second complete handoff when both base practices fit", async () => {
  const h = await fixture();
  const earlier = await h.publish({ practice: "Require a versioned artifact. " + "a".repeat(160) });
  const recent = await h.publish({ familyId: "parallel", practice: "Use non-overlapping deliverables.",
    evaluation: { schema: "collaboration-evaluation/v1", mechanism: "Separate ownership.",
      alternatives: [{ explanation: "Missing input.", discriminator: "Read the input inventory." }],
      expectedObservations: [{ id: "split", observation: "No overlap." }],
      reconsiderWhen: ["Shared mutable state. " + "b".repeat(265)] } });
  const result = await h.store.prepareExperience(input);
  assert.ok(result.ok);
  assert.deepEqual(result.versionIds, [recent, earlier]);
  assert.match(result.text, /Require a versioned artifact/);
  assert.ok(result.text.length <= input.maxChars);
});

test("a sourced counterexample reaches the actual next PA request after replay without changing the frozen turn", async () => {
  const h = await fixture(), version = await h.publish(), first = turn(h, "first");
  const original = await first();
  assert.match(original, /Partition into disjoint/);
  const before = JSON.stringify(h.state().assets);
  await respond(h, version);
  assert.equal(await first(), original);
  h.replay();
  const next = await turn(h, "second")();
  assert.match(next, /做法存在反例/);
  assert.match(next, /前置产物/);
  assert.doesNotMatch(next, /DO_NOT_INJECT_FREE_TEXT/);
  assert.equal(JSON.stringify(h.state().assets), before);
  assert.equal(h.state().jobs.length, 0);
  const replacement = await h.publish({ parentVersion: version, practice: "Wait for the producer." });
  const revised = await turn(h, "third")();
  assert.match(revised, /Wait for the producer/);
  assert.doesNotMatch(revised, /做法存在反例|Partition into disjoint/);
  const selected = await h.store.prepareExperience(input);
  assert.ok(selected.ok);
  assert.deepEqual(selected.versionIds, [replacement]);
});

test("an ambiguous batch failure stays unattributed and a later mismatch annotates only the assessed card", async () => {
  const h = await fixture(), first = await h.publish();
  await h.publish({ familyId: "merge", practice: "Reconcile totals." });
  await turn(h, "batch")();
  await respond(h);
  const unchanged = await turn(h, "again")();
  assert.doesNotMatch(unchanged, /做法存在反例|情境曾不符/);
  await respond(h, first, "context_mismatch");
  const found = await h.store.inspectExperience(input);
  assert.ok(found.ok);
  assert.match(found.items.find(item => item.versionId === first)!.card, /情境曾不符/);
  assert.doesNotMatch(found.items.find(item => item.familyId === "merge")!.card, /情境曾不符/);
  const next = await turn(h, "different")();
  assert.equal(next.split("情境曾不符").length, 2);
  assert.doesNotMatch(next, /做法存在反例/);
});

test("a lone negative claim is qualified, never presented as a verdict or stripped to fit a tight slot", async () => {
  const h = await fixture();
  await h.publish();
  const initial = await h.store.prepareExperience(input);
  assert.ok(initial.ok);
  await turn(h, "only")();
  await respond(h);
  const current = await h.store.prepareExperience(input);
  assert.ok(current.ok);
  assert.match(current.text, /未见帮助.*归因未定/);
  assert.notEqual(initial.selectionId, current.selectionId);
  const tight = await h.store.prepareExperience({ ...input, maxChars: initial.text.length });
  assert.ok(tight.ok);
  assert.deepEqual(tight.versionIds, []);
  const cancelled = AbortSignal.abort();
  const previous = h.state().collaborationRuntimeReceipts?.length;
  assert.doesNotMatch(await turn(h, "cancelled")(cancelled), /Partition into disjoint/);
  assert.equal(h.state().collaborationRuntimeReceipts?.length, previous);
});

test("a specific exact match gets the scarce slot ahead of newer generic advice without guessing missing context", async () => {
  const h = await fixture(), conditions = { taskFamily: "ledger", dependency: "artifact" as const, responsibility: "allocate" };
  const specific = await h.publish({ conditions, practice: "Wait for the previous balance." });
  const broad = await h.publish({ familyId: "general" });
  const context = { taskFamily: "ledger", dependency: "artifact" as const, responsibilities: ["allocate"] };
  const result = await h.store.prepareExperience({ owner, context: { ...context, surface: "code" }, maxChars: 100 });
  assert.ok(result.ok);
  assert.deepEqual(result.versionIds, [specific]);
  const missing = await h.store.prepareExperience(input);
  assert.ok(missing.ok);
  assert.deepEqual(missing.versionIds, [broad]);
  const discovery = await h.store.inspectExperience({ owner, context: { ...context, surface: "code" }, maxChars: 600 }, { limit: 1 });
  assert.ok(discovery.ok);
  assert.deepEqual(discovery.items.map(item => item.versionId), [specific]);
});

test("a shared context leaves room for each practice and its own exception without transferring a warning", async () => {
  const h = await fixture();
  const situation = "Complete the warehouse ownership check and compare the manifest to the final recipient list.";
  const publish = (familyId: string, practice: string, exception: string) => h.publish({ familyId, practice, situation,
    evaluation: { schema: "collaboration-evaluation/v1", mechanism: "Match a verified station.",
      alternatives: [{ explanation: "Late input", discriminator: "Check availability." }],
      expectedObservations: [{ id: "coord.v1.dependency_ready", observation: "Ready." }], reconsiderWhen: [exception] } });
  const one = await publish("pick", "Reuse the item register.", "Fresh scan required.");
  const two = await publish("pack", "Seal after weighing.", "Weight has changed.");
  const three = await publish("ship", "Allocate one courier.", "Route was withdrawn.");
  await turn(h, "before-return")();
  await respond(h, three);
  h.replay();
  const window = await h.store.prepareExperience({ ...input, maxChars: 490 });
  assert.ok(window.ok);
  assert.deepEqual(window.versionIds, [three, two, one]);
  assert.ok(window.text.length <= 490);
  assert.match(window.text, /做法存在反例[\s\S]*Allocate one courier[\s\S]*Route was withdrawn/);
  assert.match(window.text, /Seal after weighing[\s\S]*Weight has changed[\s\S]*Reuse the item register[\s\S]*Fresh scan required/);
  assert.equal(window.text.split("做法存在反例").length, 2);
  assert.doesNotMatch(window.text, /DO_NOT_INJECT_FREE_TEXT/);
});

test("the experience window always fits a complete, attributable dispatch", async () => {
  const h = await fixture();
  for (let n = 0; n < 37; n++) await h.publish({ familyId: "f" + n, situation: "s", responsibilities: ["r"], practice: "p" + n });
  const result = await h.store.prepareExperience({ ...input, maxChars: 2400 });
  assert.ok(result.ok);
  assert.equal(result.versionIds.length, 32);
  assert.deepEqual(result.text.match(/\bp\d+\b/g), Array.from({ length: 32 }, (_, n) => "p" + (36 - n)));
  const boundary = { executionId: "run:dense", taskId: "task:dense", round: 1, role: "personal_agent", configurationRef: "personal-agent:v1" };
  const receipt = { owner, versionIds: result.versionIds, recordedAt: now() };
  assert.ok((await h.store.recordLoad({ ...receipt, receiptId: "load:dense", boundary })).ok);
  assert.ok((await h.store.recordDispatch({ ...receipt, receiptId: "dispatch:dense", boundary: { ...boundary, requestId: "provider:dense" } })).ok);
  assert.ok((await h.store.recordUseFeedback({ ...receipt, usageReceiptId: "dispatch:dense", receiptId: "response:dense",
    sourceRefs: ["artifact:dense"], summary: "Joint result only.", outcome: "uncertain" })).ok);
  h.replay();
});

test("the learning window retains a sourced assessment through later unassessed requests and shows its actual conditions", async () => {
  const h = await fixture(), id = await h.publish(), run = turn(h, "retry");
  await run();
  await respond(h, id);
  for (let i = 0; i < 4; i++) await run();
  const history = h.history();
  assert.equal(history.items[0]?.omittedUses, 2);
  assert.ok(history.items[0]?.uses.some(use => use.feedback?.assessment?.diagnosis === "practice_defect"));
  assert.deepEqual(history.items[0]?.conditions, input.context);
});

test("the most recently revised family wins a tie for one remaining slot", async () => {
  const h = await fixture(), parentVersion = await h.publish();
  await h.publish({ familyId: "unrelated", practice: "Another practice." });
  const revised = await h.publish({ parentVersion, practice: "A revised practice." });
  const selected = await h.store.prepareExperience({ ...input, maxChars: 90 });
  assert.ok(selected.ok);
  assert.deepEqual(selected.versionIds, [revised]);
});

test("a diagnosis with no contrary observation stays a suspicion, never a confirmed counterexample", async () => {
  const h = await fixture(), id = await h.publish();
  await turn(h, "inconclusive")();
  const dispatch = h.state().collaborationRuntimeReceipts?.at(-1);
  assert.ok(dispatch?.phase === "dispatched");
  assert.ok((await h.store.recordUseFeedback({ owner, versionIds: [id], usageReceiptId: dispatch.receiptId,
    receiptId: "feedback:inconclusive", summary: "An unresolved hypothesis", outcome: "uncertain", sourceRefs: ["artifact:result"],
    assessments: [{ versionId: id, diagnosis: "practice_defect", observations: [] }], recordedAt: now() })).ok);
  const next = await turn(h, "after-inconclusive")();
  assert.match(next, /怀疑做法不合适/);
  assert.doesNotMatch(next, /做法存在反例/);
});

test("unversioned observation names cannot silently acquire the meaning of new probes", async () => {
  const h = await fixture();
  const id = await h.publish({ evaluation: { schema: "collaboration-evaluation/v1", mechanism: "Alternative meaning",
    alternatives: [{ explanation: "Context", discriminator: "Check file contents" }],
    expectedObservations: [{ id: "dependency_ready", observation: "An unused package has been removed." }],
    reconsiderWhen: ["Packaging requires this dependency."] } });
  await turn(h, "legacy")();
  await respond(h, id, "practice_defect", "dependency_ready");
  const next = await turn(h, "after-legacy")();
  assert.match(next, /做法存在反例/);
  assert.doesNotMatch(next, /前置产物/);
});

test("distinct sourced contradictions suggest separate checks without copying the original report", async () => {
  const probes = {
    split_coverage: /拆分边界/, role_fit: /角色能力/, input_ready: /输入材料/, unique_work: /重复分工/,
    dependency_ready: /前置产物/, review_detection: /漏检项/, merge_integrity: /合并遗漏/,
    coordination_cost: /单人完成|本地完成/,
  };
  for (const [key, expected] of Object.entries(probes)) {
    const h = await fixture(), expectationId = "coord.v1." + key;
    const id = await h.publish({ evaluation: { schema: "collaboration-evaluation/v1", mechanism: "Check one risk.",
      alternatives: [{ explanation: "External cause", discriminator: "Check the original evidence." }],
      expectedObservations: [{ id: expectationId, observation: "Evaluate " + key }], reconsiderWhen: ["When contradicted."] } });
    await turn(h, "probe")();
    await respond(h, id, "practice_defect", expectationId);
    const next = await turn(h, "next-probe")();
    assert.match(next, expected);
    assert.doesNotMatch(next, /DO_NOT_INJECT_FREE_TEXT/);
    for (const [other, unrelated] of Object.entries(probes)) if (other !== key) assert.doesNotMatch(next, unrelated);
  }
});

test("repeated positive reports with one source do not evict an earlier contrary observation from learning", async () => {
  const h = await fixture(), version = await h.publish(), run = turn(h, "window");
  await run();
  await respond(h, version);
  for (let count = 0; count < 4; count++) {
    await run();
    const dispatch = h.state().collaborationRuntimeReceipts?.at(-1);
    assert.ok(dispatch?.phase === "dispatched");
    const feedback = await h.store.recordUseFeedback({ owner, versionIds: [version], usageReceiptId: dispatch.receiptId,
      receiptId: "feedback:repeat:" + count, summary: "Same output", outcome: "helped", sourceRefs: ["artifact:shared"],
      recordedAt: now() });
    assert.ok(feedback.ok);
  }
  const item = h.history().items[0]!;
  assert.equal(item.uses.filter(use => use.feedback?.outcome === "helped").length, 1);
  assert.ok(item.uses.some(use => use.feedback?.assessment?.diagnosis === "practice_defect"));
  assert.equal(item.omittedUses, 3);
  assert.match(await turn(h, "next")(), /做法存在反例/);
});
