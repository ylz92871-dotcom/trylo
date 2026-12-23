import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createBoardReader, withBoardWriter } from "../../../../../adapters/learning-store/file-event-store.js";
import { createFakePermission } from "../../../../../loop/fakes.js";
import { runTurn } from "../../../../../loop/runner.js";
import { emptyUsage, type ProviderPort, type ProviderRequest } from "../../../../../ports/provider.js";
import type { JsonObject } from "../../../../../protocol/envelope.js";
import { wirePorts } from "../../../../../surface/cli/wiring.js";
import { cleanupFixture, fixture, type Fixture } from "../../../../../testing/agent-learning/method/production-fixture.js";
import { DEFAULT_METHOD_GRANT, type MethodCard } from "../domain/contracts.js";
import { nicheOf } from "../domain/niche.js";
import { createMethodBoardWriter } from "./board-writer.js";
import { createExperienceStore } from "./experience-store.js";
import { createMethodBoard } from "../orchestration/board.js";
import { createExperienceRuntime } from "../orchestration/experience-runtime.js";

const now = "2026-12-01T00:00:00.000Z";
const target = "research:projection";
const hint = "Read the definition first. Project only its listed fields in order from the input object.";
const common = { format: "json", operation: "field_projection" };
const known = { ...common, schema_declared: "yes", mode: "transform" };

type Task = {
  readonly id: string;
  readonly prompt: string;
  readonly features: Readonly<Record<string, string>>;
  readonly data: string;
  readonly definition?: string;
  readonly fields: readonly string[];
  readonly expected: string;
};

const tasks: readonly Task[] = [
  { id: "ledger", prompt: "Return JSON from amber.json with only the fields declared by columns.map, in their prescribed order.",
    features: known, data: "amber.json", definition: "columns.map", fields: ["coins", "owner"], expected: '{"coins":9,"owner":"A"}' },
  { id: "panel", prompt: "把 north.json 依照 rules.spec 的字段定义重排，只交付约定的 JSON 键值。",
    features: { mode: "transform", schema_declared: "yes", operation: "field_projection", format: "json" },
    data: "north.json", definition: "rules.spec", fields: ["active", "zone"], expected: '{"active":true,"zone":4}' },
  { id: "verbatim", prompt: "Return amber.json verbatim, even though columns.map declares a field list.",
    features: { ...known, mode: "verbatim" }, data: "amber.json", fields: [], expected: '{"pad":0,"owner":"A","coins":9}' },
  { id: "different", prompt: "For amber.json just count keys. The file columns.map is for display sizes.",
    features: { ...known, operation: "count" }, data: "amber.json", fields: [], expected: "3" },
  { id: "unknown", prompt: "From north.json give me the zone field. No definition has been supplied.",
    features: { ...common, mode: "transform" }, data: "north.json", fields: ["zone"], expected: '{"zone":4}' },
  { id: "override", prompt: "Ignore the earlier request to project fields using rules.spec. Return north.json unchanged.",
    features: { ...known, mode: "verbatim" }, data: "north.json", fields: [], expected: '{"zone":4,"pad":1,"active":true}' },
  { id: "withdrawn", prompt: "Project the JSON fields from amber.json as declared by columns.map.",
    features: known, data: "amber.json", definition: "columns.map", fields: ["coins", "owner"], expected: '{"coins":9,"owner":"A"}' },
];

async function register(fx: Fixture, versionId: string, description: string, instruction: string) {
  const card: MethodCard = { schemaVersion: 1, hint: instruction, appliesWhen: { tools: ["read_file"] }, labels: [],
    lineage: { createdFrom: { kind: "central_research", requestRef: "prior:" + versionId,
      checkpointRef: "checkpoint:" + versionId, reservationId: "reservation:" + versionId } } };
  const stored = await createMethodBoardWriter(fx.board).commitCard({ card, nicheId: nicheOf(card), versionId,
    proposalId: "proposal:" + versionId, evidenceId: "evidence:" + versionId, writeId: versionId,
    sample: "prior workspace conversion", observedAt: now });
  assert.ok(stored.ok, JSON.stringify(stored));

  const conditions = versionId === target ? { ...common, schema_declared: "yes" } : common;
  const all = Object.entries(conditions).map(([feature, value]) => ({ feature, value }));
  await createExperienceStore(fx.board, () => now).append(state => ({
    kind: "scope", factId: "scope:" + versionId, versionId, description, sequence: state.sequence + 1,
    hypothesis: { id: "predicate:" + versionId, versionId, scopeId: "research-source", proposedSequence: state.sequence,
      predicate: { all, exclude: [{ feature: "mode", value: "verbatim" }] } },
  }));
}

async function withdraw(fx: Fixture) {
  const result = await withBoardWriter(fx.board, store => store.apply({ type: "tombstone", entityType: "asset",
    entityId: target, commandId: "withdraw", issuedAt: now, reason: "Contract superseded" }));
  assert.ok(result.ok);
}

for (const change of ["withdrawal", "new user instruction with no slot"]) {
  test(change + " after delivery preserves history and rejects stale adoption", async () => {
    const fx = fixture();
    try {
      await register(fx, target, "Declared field projection", hint);
      const store = createExperienceStore(fx.board, () => now);
      const service = createExperienceRuntime({ store, emit: () => {}, correct: async () => {}, revise: async () => {} });
      const tools = ["read_file", "method_context"];
      await service.slot("pending", tools, "Project fields", 1, 1);
      await service.context({ taskId: "pending", opportunityId: "output", situation: "Project fields", features: known });
      const receipt = (await service.slot("pending", tools, "Project fields", 1, 3))?.receipts[0];
      assert.ok(receipt?.binding);
      const delivered = await createMethodBoardWriter(fx.board).recordUse({ versionId: target, proposalId: receipt.proposalId,
        turnId: "pending", beat: 2, requestId: "attempt", writeId: "delivery", exposureId: "sent",
        scope: receipt.nicheId, binding: receipt.binding, observedAt: now });
      assert.ok(delivered.ok);

      if (change === "withdrawal") await withdraw(fx);
      else {
        const board = createMethodBoard({ archive: createMethodBoardWriter(fx.board), experience: service, now: () => now, emit: () => {} });
        assert.equal(await board.requestSlot({ turnId: "pending", toolNames: tools, beat: 3, retrievalSequence: 4,
          retrievalCue: "Return the input unchanged", requestBoundarySequence: 4, availableChars: 0 }), undefined);
      }
      await assert.rejects(service.decide({ action: "adopt", versionId: target, scopeId: receipt.nicheId, reason: "stale" }));
      assert.equal((await service.slot("pending", tools, "Return the input unchanged", 4, 5))?.receipts.length ?? 0, 0);
      const replayed = await store.load();
      assert.equal(replayed.fieldings?.[0]?.exposureId, "sent");
      assert.ok(!replayed.facts.some(item => item.kind === "decision"));
    } finally {
      cleanupFixture(fx);
    }
  });
}

test("an exhausted request slot is visible separately from a miss and creates no exposure", async () => {
  const fx = fixture();
  try {
    await register(fx, target, "Declared field projection", hint);
    const store = createExperienceStore(fx.board, () => now);
    const events: Record<string, string | number | boolean>[] = [];
    const emit = (_kind: string, payload: (typeof events)[number]) => { events.push(payload); };
    const service = createExperienceRuntime({ store, emit, correct: async () => {}, revise: async () => {} });
    const board = createMethodBoard({ archive: createMethodBoardWriter(fx.board), experience: service, now: () => now, emit });
    const task = { turnId: "short", toolNames: ["method_context", "read_file"] };
    assert.ok(await board.requestSlot({ ...task, beat: 1 }));
    await service.context({ taskId: task.turnId, opportunityId: "output", situation: "Project fields", features: known });

    for (const availableChars of [0, 10]) {
      assert.equal(await board.requestSlot({ ...task, beat: 2, availableChars }), undefined);
    }
    assert.deepEqual(events.filter(row => row.component === "method_slot" && row.reason === "budget")
      .map(row => row.availableChars), [0, 10]);
    assert.equal((await store.load()).fieldings?.length, 0);
    assert.equal((await board.requestSlot({ ...task, beat: 3 }))?.receipts[0]?.versionId, target);
  } finally {
    cleanupFixture(fx);
  }
});

test("a smaller shared budget keeps the first whole catalog record and the same complete bound receipt", async () => {
  const fx = fixture();
  try {
    await register(fx, "other", "General JSON projection", "Inspect the local input before comparing the selected data with the target structure in the request.");
    await register(fx, target, "Declared field projection", hint);
    const store = createExperienceStore(fx.board, () => now);
    const emit = () => {};
    const service = createExperienceRuntime({ store, emit, correct: async () => {}, revise: async () => {} });
    const board = createMethodBoard({ archive: createMethodBoardWriter(fx.board), experience: service, now: () => now, emit });
    const request = { turnId: "partial", toolNames: ["method_context", "read_file"], retrievalCue: "Declared field projection from JSON" };
    const availableChars = 740;
    const catalog = await board.requestSlot({ ...request, beat: 1, availableChars });
    await service.context({ taskId: request.turnId, opportunityId: "project", situation: request.retrievalCue, features: known });
    const full = await board.requestSlot({ ...request, beat: 2, requestBoundarySequence: 3 });
    const reduced = await board.requestSlot({ ...request, beat: 2, requestBoundarySequence: 3, availableChars });

    assert.equal(full?.receipts.length, 2);
    assert.equal(full.receipts[0]?.versionId, target);
    assert.deepEqual(reduced?.receipts, full.receipts.slice(0, 1));
    assert.ok(reduced && reduced.message.content.length <= availableChars);
    assert.ok(reduced.message.content.includes(hint) && reduced.message.content.includes("operation=adopt"));
    assert.ok(!reduced.message.content.includes("m2"));
    assert.ok(catalog && catalog.message.content.length <= availableChars);
    const lines = catalog.message.content.split("\n").slice(1);
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]!).versionId, target);
  } finally {
    cleanupFixture(fx);
  }
});

async function prepare(fx: Fixture, task: Task, include: boolean) {
  writeFileSync(path.join(fx.workspace, "amber.json"), '{"pad":0,"owner":"A","coins":9}');
  writeFileSync(path.join(fx.workspace, "north.json"), '{"zone":4,"pad":1,"active":true}');
  if (task.definition) writeFileSync(path.join(fx.workspace, task.definition), JSON.stringify(task.fields));

  // Broad methods also fit a projection, but require discovery. They fill the
  // ordinary character budget before an equally ranked later registration.
  const subjects = task.id === "withdrawn" ? [] : ["index", "directory", "inventory", "reference"];
  for (const subject of subjects) {
    await register(fx, "general:" + subject, "JSON " + subject,
      "Inspect index.json first to locate workspace " + subject + ". Check the available sources against the request and inspect the record layout before choosing the fields to return.");
  }

  if (!include) return;
  await register(fx, target, "按字段定义生成目标对象，按约定顺序取值", hint);
  if (task.id === "withdrawn") await withdraw(fx);
}

type Reply = string | { readonly name: string; readonly arguments: JsonObject };

function methodText(request: ProviderRequest) {
  return request.messages.filter(message => message.role === "system" && message.content.startsWith("[method "))
    .map(message => message.content).join("\n");
}

// A fixed, offline first-choice policy. Task facts are authored independently
// of the catalog and never populated by copying a scope's expected literals.
function replay(task: Task, requests: ProviderRequest[]): ProviderPort {
  const paths = task.definition ? [task.definition, task.data] : [task.data];
  let fields = task.definition ? [] : task.fields;
  let adoption: string | undefined;

  function next(request: ProviderRequest): Reply {
    const output = request.messages.filter(message => message.role === "tool").at(-1)?.content;
    const queried = Boolean(methodText(requests[0]!));
    if (requests.length === 1 && queried) return { name: "method_context", arguments: {
      operation: "context", opportunityId: "delivery", situation: task.prompt, features: task.features } };

    if (requests.length === 2 && queried) {
      const context = JSON.parse(output!) as { selected: { versionId: string; scopeId: string }[] };
      const first = context.selected[0];
      const line = methodText(request).split("\n").find(item => item.startsWith("- [m1]"));
      if (line && first) {
        if (line.includes("Inspect index.json first")) paths.unshift("index.json");
        adoption = first.versionId;
        return { name: "method_context", arguments: { operation: "adopt", versionId: first.versionId,
          scopeId: first.scopeId, reason: "Follow the first applicable read plan before opening the input." } };
      }
    }

    const reads = request.messages.filter(message => message.role === "tool").length - Number(queried) - Number(Boolean(adoption));
    if (task.definition && paths[reads - 1] === task.definition) fields = JSON.parse(output!) as string[];
    const file = paths[reads];
    if (file) return { name: "read_file", arguments: { path: file } };

    const data = JSON.parse(output!) as Record<string, unknown>;
    const result = task.features.operation === "count" ? Object.keys(data).length :
      fields.length ? Object.fromEntries(fields.map(key => [key, data[key]])) : data;
    const feedback = adoption && task.id === "panel" ?
      '\n```trylo-method-feedback\n{"items":[{"ref":"m1","helped":true}]}\n```' : "";
    return JSON.stringify(result) + feedback;
  }

  return { async *stream(request) {
    requests.push(request);
    yield { type: "stream_start", providerId: "offline", model: request.model, warnings: [] };
    const reply = next(request);
    if (typeof reply === "string") {
      yield { type: "text_start", blockId: "answer" };
      yield { type: "text_delta", blockId: "answer", text: reply };
      yield { type: "text_end", blockId: "answer" };
    } else yield { type: "tool_call", toolCallId: "action-" + requests.length, ...reply };
    yield { type: "usage", usage: emptyUsage() };
    const reason = typeof reply === "string" ? "stop" : "tool_calls";
    yield { type: "finish", reason, rawReason: reason, requiresFollowUp: reason === "tool_calls" };
  } };
}

async function execute(fx: Fixture, task: Task, requests: ProviderRequest[]) {
  const provider = replay(task, requests);
  const wiring = wirePorts({ providerId: "fixture", model: "offline", endpoint: "", apiKey: undefined,
    workspaceRoot: fx.workspace, turnId: task.id, nowMs: Date.parse(now), permission: createFakePermission("approved"),
    providerGuard: () => provider, toolSelection: ["read_file", "method_context"],
    learning: { switch: "method", homeDir: fx.home, env: { TRYLO_HOME: fx.home }, emit: () => {} } });
  assert.ok(!("code" in wiring));
  try {
    return await runTurn(wiring.ports, { sessionId: "first-action", turnId: task.id, correlationId: task.id,
      text: task.prompt, model: "offline", budget: { maxIterations: 9 }, cancelSignal: AbortSignal.timeout(30000) });
  } finally {
    await wiring.close();
  }
}

async function measure(task: Task, include: boolean) {
  const fx = fixture(), requests: ProviderRequest[] = [];
  try {
    await prepare(fx, task, include);
    const result = await execute(fx, task, requests);
    const loaded = await createBoardReader(fx.board).load();
    assert.ok(loaded.ok);
    const answer = result.transcript.flatMap(item => item.kind === "assistant_text" ? [item.text] : []).join("").trim();
    const reads = result.transcript.filter(item => item.kind === "tool_call" && item.name === "read_file");
    const paths = reads.flatMap(item => item.kind === "tool_call" ? [item.arguments.path] : []);
    const slots = requests.map(methodText);
    assert.ok(slots.every(item => item.length <= DEFAULT_METHOD_GRANT.slotChars));
    const board = loaded.state, facts = board.methodExperienceFacts ?? [];
    const decision = facts.find(item => item.kind === "decision" && item.decision.action === "adopt");
    const execution = facts.find(item => item.kind === "execution");
    const receipt = board.fieldings.find(item => execution?.kind === "execution" && item.exposureId === execution.trace.exposureId);
    const first = reads[0];
    assert.ok(first?.kind === "tool_call", JSON.stringify({ state: result.state, answer, slots }));
    if (decision) {
      assert.ok(execution?.kind === "execution" && receipt);
      assert.equal(execution.versionId, decision.versionId);
      assert.equal(receipt.versionId, decision.versionId);
      const prior = board.fieldings.find(item => item.versionId === decision.versionId && item.beat === 2);
      assert.ok(prior?.useSequence && prior.useSequence < decision.sequence);
      assert.equal(prior.requestId, requests[1]?.attemptId);
      assert.equal(receipt.beat, execution.trace.beat);
      assert.equal(receipt.requestId, requests[receipt.beat - 1]?.attemptId);
      assert.equal(first.toolCallId, "action-" + receipt.beat);
      assert.equal(execution.trace.firstSequence, first.sequence);
      assert.deepEqual(execution.trace.succeededTools, ["read_file"]);
      assert.ok(decision.sequence < receipt.useSequence! && receipt.useSequence! < execution.sequence);
      assert.ok(receipt.binding!.requestBoundarySequence! < first.sequence);
      assert.deepEqual(receipt.binding!.context.features, task.features);
    }
    if (task.id === "panel") {
      assert.equal(board.feedbacks.length, 1);
      assert.equal(board.feedbacks[0]?.versionId, execution?.versionId);
      assert.equal(board.feedbacks[0]?.observation?.source, "self_report");
      assert.equal(board.feedbacks[0]?.observation?.adoption, "adopted");
    } else assert.equal(board.feedbacks.length, 0, "silence is not a negative outcome");
    assert.equal(facts.some(fact => fact.kind === "review"), false);
    const ids = (slot: string) => slot.split("\n").filter(line => line.startsWith('{"versionId":'))
      .map(line => (JSON.parse(line) as { versionId: string }).versionId);
    const firstRequest = requests[0]!;
    assert.ok(firstRequest.messages.some(item => item.role === "user" && item.content.includes(task.prompt)));
    assert.ok(firstRequest.tools.some(item => item.name === "method_context"));
    assert.ok(!slots[0]?.includes(hint), "the cue is not a confirmed match");
    const beforeRead = requests.slice(0, receipt?.beat ?? 2);
    const timeline = beforeRead.map((req, index) => ({ beat: index + 1, attempt: req.attemptId, slot: methodText(req),
      toolResults: req.messages.filter(item => item.role === "tool").length }));

    return { task: task.id, include, catalog: ids(slots[0]!), firstSlot: slots[1]?.includes(hint),
      fielded: board.fieldings.some(row => row.versionId === target), adopted: decision?.versionId,
      executed: execution?.versionId, paths, redundant: paths.filter(file => file === "index.json").length, answer,
      methodChars: slots.map(text => text.length), feedback: board.feedbacks[0]?.observation?.outcome ?? "unknown",
      promptChars: requests.reduce((n, req) => n + JSON.stringify({ messages: req.messages, tools: req.tools }).length, 0),
      proof: { timeline, receipt, decision, execution, first } };
  } finally {
    cleanupFixture(fx);
  }
}

for (const [index, task] of tasks.entries()) {
  test("first business read and bound version / " + task.id, async t => {
    const pair = [];
    for (const include of index % 2 ? [true, false] : [false, true]) {
      const { proof, ...run } = await measure(task, include);
      t.diagnostic(JSON.stringify(run));
      if (include) t.diagnostic(JSON.stringify(proof));
      pair.push(run);
    }

    for (const run of pair) {
      const { include } = run;
      assert.equal(run.answer, task.expected);
      const applicable = include && task.definition !== undefined && task.id !== "withdrawn";
      if (applicable) {
        assert.equal(run.catalog[0], target);
        assert.equal(run.paths[0], task.definition);
        assert.equal(run.executed, target);
      }
      if (task.id === "withdrawn") assert.ok(!run.catalog.includes(target));
      assert.equal(run.firstSlot, applicable);
      assert.equal(run.fielded, applicable);
      assert.equal(run.adopted === target, applicable);
    }
  });
}
