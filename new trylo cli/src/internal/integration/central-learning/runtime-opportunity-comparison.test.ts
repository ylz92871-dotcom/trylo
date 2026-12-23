import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { testScratchPath } from "../../testing/scratch.js";
import { createOpenAiCompatibleProvider } from "../../adapters/provider/openai-compatible.js";
import { createBoardReader, withBoardWriter } from "../../adapters/learning-store/file-event-store.js";
import { enqueueToolLearningPlan } from "../../learning/agent/subsystems/tool/runtime/index.js";
import { toolLearningFundingIdentity } from "../../learning/agent/subsystems/tool/domain/evolution/funding-identity.js";
import type { ToolLearningPlan } from "../../learning/agent/subsystems/tool/domain/evolution/pipeline.js";
import type { CentralDeliberationRequest, CentralRuntimeSnapshot } from "../../learning/central/runtime/contracts.js";
import type { CoordinationAction } from "../../learning/control/coordination-contract.js";
import type { BoardState } from "../../learning/control/state.js";
import { centralBudgetProjection } from "../../learning/control/central-budget-state.js";
import { canonicalJson } from "../../learning/control/hash.js";
import { reduce } from "../../learning/control/reducer.js";
import type { RewardV2Draft } from "../../learning/reward/v2-facts.js";
import { createCentralAccountingFunding, createCentralAccountingFundingAtRoot } from "../learning-content/central-accounting-funding.js";
import { createCentralResponseWindowDraft } from "../learning-allocation/response-registration.js";
import { createCentralPursuitObservationDraft } from "../learning-allocation/pursuit-observations.js";
import { CENTRAL_PROPOSAL_DEFINITION } from "./candidates.js";
import type { CentralLearningExecutionPort } from "./contracts.js";
import { createCentralLearningDriver } from "./runtime-driver.js";
import { ensureCentralLearningBudget } from "./budget.js";
import { createCentralCollaborationExecution } from "./collaboration.js";
import { createCentralDeliberationReceiptsAtRoot } from "./deliberation-receipts.js";
import { createCentralModelDeliberation } from "./deliberation.js";
import { createCentralRuntimeSource } from "./runtime-source.js";
import { centralStageUnitId } from "./stage-unit.js";
import { createCentralToolExecutor } from "./tool-executor.js";

const scope = "workspace:compare", workspace = "native:compare", at = "2026-12-03T01:00:00.000Z";
const budgetId = "root:comparison", authorizationRef = "controlled-comparison";
const signal = new AbortController().signal;
const allowance = { schemaVersion: 2 as const, unit: "total_model_tokens" as const,
  maxTokens: 160000, maxCalls: 8, maxSteps: 8, maxPromptChars: 60000 };
const plan: ToolLearningPlan = { schemaVersion: 1, type: "tool_learning_plan", scope: workspace, createdAt: at,
  capability: "Validate a structured delivery against its schema.",
  trigger: { runId: "task:shared", proposalKey: "validator", action: "user_requested", evidenceRefs: ["input:schema"] } };
const tool = toolLearningFundingIdentity(plan);
const directions = [{ domain: "tool", issueId: tool.issueId, grantId: tool.grantId },
  { domain: "collaboration", issueId: "issue:handoff", grantId: "grant:handoff" }] as const;

function apply(state: BoardState, action: CoordinationAction): BoardState {
  const result = reduce(state, { type: "coordinate_learning", action, commandId: `setup:${state.sequence}`, issuedAt: at });
  assert.ok(result.ok, JSON.stringify(result.ok ? "" : result.reason));
  return result.state;
}

async function nativeFixture(t: TestContext) {
  const boardRoot = await mkdtemp(testScratchPath("opportunity-comparison-"));
  t.after(() => rm(boardRoot, { recursive: true, force: true }));
  assert.ok((await enqueueToolLearningPlan(boardRoot, plan)).ok);
  const native = createCentralToolExecutor({ boardRoot, centralScope: scope, scope: workspace, now: () => Date.parse(at),
    authorized: () => true, mode: "after_turn", modelRef: "test:offline", run: async () => assert.fail("worker") });
  assert.deepEqual(await native.nominate!(signal), [tool.issueId]);
  const handoff: CoordinationAction = { kind: "report", scope, issueId: directions[1].issueId, problemKey: "handoff:missing-schema",
    report: { reportId: "report:handoff", source: { teamRunId: "team:local", taskId: plan.trigger.runId, memberId: "personal_agent" },
      facts: ["The recipient lost the schema."], evidenceRefs: ["input:schema"] } };
  return { boardRoot, native, handoff };
}

async function original(t: TestContext, calls = 8) {
  const { boardRoot, handoff } = await nativeFixture(t);
  const read = await createBoardReader(boardRoot).load();
  assert.ok(read.ok);

  const opened = apply(read.state, { kind: "open_budget", expectedSequence: read.state.sequence,
    budget: { schemaVersion: 1, budgetId, scope, unit: allowance.unit, authorizationRef, limits: { tokens: 200000, calls, steps: calls } } });
  return apply(opened, handoff);
}

const ownerPorts = directions.map(({ domain, issueId }): CentralLearningExecutionPort => ({
  domain, ...(domain === "tool" ? { nominate: async () => [issueId] } : {}),
  prepare: async () => assert.fail("quoting cannot recover or prepare work"),
  dispatch: async () => assert.fail("quoting cannot dispatch"), observe: async () => assert.fail("quoting cannot observe"),
}));

function source(state: BoardState, ports = ownerPorts, enabled = () => true, maximumSnapshotChars = 60000) {
  return createCentralRuntimeSource({ scope, boardRoot: "unused", enabled, ports, toolWorkspaceId: workspace,
    board: { load: async () => ({ ok: true, generation: 0, state }) }, maximumSnapshotChars });
}

function history(initial: BoardState, winner: "tool" | "collaboration" | "pending" | "neither",
  options: { otherCondition?: boolean; sources?: CentralRuntimeSnapshot["opportunities"]; priorToolGrantId?: string } = {}) {
  const { otherCondition, sources } = options;
  let state = initial;
  const append = (fact: RewardV2Draft) => {
    const result = reduce(state, { type: "record_reward_v2_fact", commandId: `record:${state.sequence}`,
      issuedAt: at, fact, expectedSequence: state.sequence });
    assert.ok(result.ok);
    state = result.state;
  };

  for (const direction of directions) {
    const { domain } = direction;
    const grantId = sources ? (domain === "tool" ? options.priorToolGrantId ?? "grant:previous-tool" : "grant:previous-team")
      : direction.grantId;
    const issueId = sources ? "previous:" + domain : direction.issueId;
    const previous = sources?.find(row => row.subject.plane === "agent" && row.subject.domain === domain);
    if (sources) {
      const report = initial.learningIssues!.find(row => row.issueId === direction.issueId)!.reports[0]!;
      state = apply(state, { kind: "report", issueId, scope, problemKey: "earlier:" + domain,
        report: { ...report, reportId: "earlier:" + domain } });
    }
    state = apply(state, { kind: "decide", issueId, decision: "focused_learning", expectedRevision: 1,
      reason: "Review the schema transfer", sourceRefs: ["input:schema"] });
    state = apply(state, { kind: "fund", domain, issueId, grantId, expectedSequence: state.sequence, expectedRevision: 2,
      budgetId, authorizationRef, planRef: `plan:${domain}`, allowance: { ...allowance, maxTokens: 16000, maxCalls: 2, maxSteps: 2 } });
    const conditionHash = (otherCondition && domain === "tool" ? "b" : "a").repeat(64);
    const target = { key: "first-check", utilityUnit: "pass", referenceKey: "held-out", baselineRuleKey: "without-learning",
      windowRef: "one-task", estimand: "deployment_response" as const };
    const policy = { scope, experimentRef: "same-schema", experimentVersion: "v1", conditionHash, utilityUnit: target.utilityUnit };
    const stageRef = `stage:${domain}`, unitId = centralStageUnitId(grantId, stageRef);
    const stage = createCentralPursuitObservationDraft({ scope, unitId, grantId, stageRef, conditionRef: conditionHash,
      objective: { instanceId: stageRef, criterion: "proposal_delivered", definitionRef: CENTRAL_PROPOSAL_DEFINITION,
        familyRef: domain, familySourceRef: "protocol:proposal" },
      sourceRef: `proposal:${domain}`, revisionRef: "revision:1", outcome: "qualified" });
    assert.equal(stage.status, "ready");
    append(stage.value);

    const id = `pair:${domain}`;
    const registered = createCentralResponseWindowDraft({ grantId, unitId, measurementIds: [id],
      comparison: { kind: "deployed_learning_vs_frozen_baseline", resultRef: `proposal:${domain}`,
        adoptionRef: `adoption:${domain}`, registrationRef: `registration:${domain}`, baselineRuleKey: target.baselineRuleKey },
      opportunity: { opportunityId: issueId, scope, instanceRef: stageRef, stage: "initial", sourceRef: previous?.sourceRef ?? `source:${domain}`,
        targetRef: target.key, windowRef: target.windowRef, conditionRef: conditionHash, baselineRef: "baseline:frozen",
        offer: { offerId: `offer:${domain}`, owner: { plane: "agent", domain }, policyRef: domain,
          reserve: { tokens: 8000, calls: 1, steps: 1 }, maxPromptChars: 12000 } } }, target,
    { ...policy, deltaBounds: { minimum: -1, maximum: 1, sourceRef: "oracle:boolean" },
      policyFamilyRef: domain, familySourceRef: "protocol:deployment" });
    assert.equal(registered.status, "ready");
    append(registered.value);
    const measurement = { id, ...policy, sourceRef: `checker:${domain}`, kind: "measured", fullStudyCost: 8000,
      baselineUtility: Number(winner !== domain), candidateUtility: Number(winner === domain) };
    if (winner !== "pending") append({ id, scope, algorithmVersion: "ws1-paired-measurement-v1", kind: "feedback",
      payloadJson: canonicalJson({ schemaVersion: 1, type: "ws1_paired_measurement", measurement, observationBinding: null }) });
    if (sources) {
      state = apply(state, { kind: "close_investment", grantId, authorizationRef, planRef: `plan:${domain}`,
        expectedSequence: state.sequence, reason: "End the preceding comparison" });
      const previousIssue = state.learningIssues!.find(item => item.issueId === issueId)!;
      state = apply(state, { kind: "decide", issueId, expectedRevision: previousIssue.revision, decision: "resolved",
        sourceRefs: ["input:schema"], reason: "Earlier study complete" });
    }
  }

  return state;
}

type Choice = { handle: string; subject: { domain: string }; constraints: string[] };

// A deterministic test consumer of the wire. No ranking or decision rule enters the product.
function select(rows: Choice[]) {
  // Maximize observed paired gain in the same unit. Ties and absent positive support defer.
  const supported = rows.flatMap(row => {
    const note = row.constraints[1]!;
    const pair = /\btask([+-]?\d+(?:\.\d+)?) n([1-9]\d*) pass\b/.exec(note);
    return !pair || !note.includes(">=") || note.includes("wait:") || Number(pair[1]) <= 0 ? [] : [{ row, gain: Number(pair[1]) }];
  }).sort((a, b) => b.gain - a.gain);
  return supported[0]?.gain === supported[1]?.gain ? undefined : supported[0]?.row;
}

const model = "offline-test";

function controlled(wires: string[], mode: "action_json" | "action_tool") {
  const provider = createOpenAiCompatibleProvider({ endpoint: "https://controlled.invalid/v1/chat/completions",
    model, responseFormats: ["json_object"], apiKey: "local-test", maxAttemptsBeforeHeaders: 1, fetchImpl: async (_, init) => {
      const body = String(init?.body);
      wires.push(body);
      const wire = JSON.parse(body);
      const input = wire.messages.find((message: { content: string }) => message.content.includes("central_learning_public_input"));
      const view = JSON.parse(input.content);
      const choice = select(view.opportunities);
      const decision = choice === undefined ? { action: "none", why: "Wait for a comparable task." }
        : { action: "create", subject: choice.handle, goal: "Improve schema transfer", why: "The paired historical check improved.",
          next: { kind: "dispatch", purpose: "Investigate the selected direction", expectedChange: "Check transfer",
            sources: [], allowance: { maxTokens: 8000, maxCalls: 1, maxSteps: 1, maxPromptChars: 12000 } } };
      const content = JSON.stringify({ decision });
      const delta = mode === "action_json" ? { content } : { tool_calls: [{ index: 0, type: "function", id: "decision",
        function: { name: wire.tools[0].function.name, arguments: content } }] };
      const events = [{ choices: [{ delta, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: mode === "action_json" ? "stop" : "tool_calls" }] },
        { choices: [], usage: { prompt_tokens: 90, completion_tokens: 10, total_tokens: 100 } }];
      return new Response(events.map(row => `data: ${JSON.stringify(row)}\n\n`).join("") + "data: [DONE]\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } });
    } });
  return provider;
}

async function firstRequest(t: TestContext, initial: BoardState, mode: "action_json" | "action_tool" = "action_json") {
  let state = initial;
  const wires: string[] = [];
  const provider = controlled(wires, mode);
  const funding = createCentralAccountingFunding({ scope, budgetId, enabled: () => true, now: () => at,
    owner: { kind: "central_deliberation", ownerId: "comparison" }, board: {
      load: async () => ({ ok: true, generation: 0, state }),
      apply: async command => {
        const result = reduce(state, command);
        if (result.ok) state = result.state;
        return result;
      },
    } });
  const deliberation = createCentralModelDeliberation({ provider, model, funding, outputMode: mode });
  const before = canonicalJson(initial);
  const initialSequence = state.sequence;
  const initialGrants = state.centralLearningGrants?.length ?? 0;
  const snapshot = await source(state).snapshot(scope, signal);
  const projection = centralBudgetProjection(state, budgetId)!;
  const request: CentralDeliberationRequest = { schemaVersion: 1, scope, budgetId, boardSequence: state.sequence,
    stateRef: "state:comparison", configuration: { schemaVersion: 1, configurationRef: "configuration:comparison", allowance, authorizationRef },
    resources: { boardSequence: state.sequence, budgetId, available: projection.available, occupied: projection.occupied,
      limits: projection.budget.limits, status: projection.status, holdReason: null },
    state: { schemaVersion: 1, scope, intents: [], completed: [], running: [], materials: [], consumedSourceRefs: [] },
    opportunities: snapshot.opportunities, materials: snapshot.materials, organization: [],
    operation: { kind: "think", operationId: "central-agenda:first", purpose: "Compare schema repair directions",
      expectedChange: "Decide whether to invest", sourceRefs: snapshot.sourceRefs } };
  const delivery = await deliberation.prepareDelivery!(request, signal);
  assert.equal(canonicalJson(state), before, "snapshot and wire quotation cannot spend, focus or change the Board");
  assert.equal(wires.length, 0);
  assert.deepEqual(delivery.opportunities, snapshot.opportunities);
  const quotation = { quoteBoardDelta: state.sequence - initialSequence,
    grantDelta: (state.centralLearningGrants?.length ?? 0) - initialGrants, preThoughtCalls: wires.length };
  const output = await deliberation.deliberate(delivery, signal);
  assert.equal(wires.length, 1);
  assert.deepEqual(state.centralLearningGrants, initial.centralLearningGrants);
  assert.deepEqual(state.learningIssues, initial.learningIssues);
  const wire = JSON.parse(wires[0]!);
  const input = wire.messages.find((message: { content: string }) => message.content.includes("central_learning_public_input"));
  const rows: Choice[] = JSON.parse(input.content).opportunities;
  const accounting = state.centralLearningBudgets![0]!.accounting!;
  assert.equal(accounting.length, 1);
  const picked = output.intents[0];
  t.diagnostic(JSON.stringify({ mode, ...quotation, publicInputChars: input.content.length, wireChars: wires[0]!.length,
    wireBytes: Buffer.byteLength(wires[0]!), reservedTokens: accounting[0]!.maxTokens, calls: wires.length,
    rows: rows.map(row => [row.subject.domain, row.constraints[1]]), selection: picked?.subject.plane === "agent" ? picked.subject.domain : "wait" }));
  return { snapshot, rows, picked };
}

test("the first actual provider request compares both owners and a fixed selector follows only paired task outcomes", async t => {
  const base = await original(t);
  const left = await firstRequest(t, history(base, "tool"));
  const right = await firstRequest(t, history(base, "collaboration"));
  assert.equal(left.rows.length, 2);
  assert.deepEqual(left.snapshot.sourceRefs, right.snapshot.sourceRefs);
  assert.deepEqual(left.snapshot.materials, right.snapshot.materials);
  assert.notDeepEqual(left.rows, right.rows);
  for (const [trial, expected] of [[left, "tool"], [right, "collaboration"]] as const) {
    assert.deepEqual(trial.rows.map(row => row.subject.domain), ["tool", "collaboration"]);
    assert.equal(trial.picked?.subject.plane, "agent");
    assert.equal(trial.picked.subject.domain, expected);
    assert.equal(trial.picked.continuation.kind, "ready");
    assert.equal(trial.picked.continuation.operation.kind, "dispatch");
    for (const row of trial.rows) assert.match(row.constraints.join(" "), /proposal 1\/1/);
  }
});

test("unfunded first decisions follow the exact registered source, with no transfer to another report", async t => {
  const base = await original(t);
  const { opportunities } = await source(base).snapshot(scope, signal);
  for (const winner of ["tool", "collaboration"] as const) {
    const prior = history(base, winner, { sources: opportunities });
    assert.ok(prior.centralLearningGrants?.every(grant => grant.status === "closed" && grant.grantId !== tool.grantId));
    const trial = await firstRequest(t, prior);
    assert.equal(trial.picked?.subject.plane, "agent");
    assert.equal(trial.picked.subject.domain, winner);
    assert.ok(lines(trial.snapshot).every(line => line.includes("focus") && line.includes("proposal 1/1")));
  }
  const stale = history(base, "tool", { sources: opportunities });
  const changed = apply(stale, { kind: "report", scope, issueId: directions[1].issueId, problemKey: "handoff:missing-schema",
    expectedRevision: 1, report: { reportId: "report:correction", source: { teamRunId: "team:local", taskId: plan.trigger.runId,
      memberId: "personal_agent" }, facts: ["Different schema."], evidenceRefs: ["input:changed"] } });
  const updated = await source(changed).snapshot(scope, signal);
  assert.match(lines(updated)[0]!, /task\+1/);
  assert.match(lines(updated)[1]!, /task\? n0/);
  const elsewhere = history(base, "tool", { sources: [] });
  const unmatched = await source(elsewhere).snapshot(scope, signal);
  assert.ok(lines(unmatched).every(line => line.includes("task? n0")));
});

test("a different issue occupying the original Tool lifetime grant is not a fresh offer", async t => {
  const base = await original(t);
  const { opportunities } = await source(base).snapshot(scope, signal);
  const conflict = history(base, "tool", { sources: opportunities, priorToolGrantId: tool.grantId });
  const trial = await firstRequest(t, conflict);
  assert.match(lines(trial.snapshot)[0]!, /wait:grant/);
  assert.equal(trial.picked, undefined);
  assert.match(lines(trial.snapshot)[1]!, /task-1/);
});

test("single-action tool transport carries the same comparison", async t => {
  const trial = await firstRequest(t, history(await original(t), "collaboration"), "action_tool");
  assert.equal(trial.picked?.subject.plane, "agent");
  assert.equal(trial.picked.subject.domain, "collaboration");
});

const lines = (snapshot: CentralRuntimeSnapshot) => snapshot.opportunities.map(row => row.constraints[1]!);

test("cold start, one remaining call after deliberation, and insufficient funds", async t => {
  const base = await original(t, 2);
  const { snapshot, picked } = await firstRequest(t, base);
  assert.equal(picked, undefined);
  assert.match(lines(snapshot)[0]!, /128/);
  for (const line of lines(snapshot)) {
    assert.match(line, /focus/);
    assert.match(line, /task\? n0/);
    assert.match(line, /at most 1/);
  }
  assert.match(lines(snapshot)[1]!, /focus\+PA .*t\?/);
  const once = await firstRequest(t, history(base, "collaboration", { sources: snapshot.opportunities }));
  assert.ok(lines(once.snapshot).every(line => line.includes("at most 1")));
  assert.equal(once.picked?.subject.plane, "agent");
  assert.equal(once.picked.subject.domain, "collaboration");
  const last = await source(await original(t, 1)).snapshot(scope, signal);
  assert.ok(lines(last).every(line => line.includes("wait")));
});

test("a different registered condition and withdrawn measurements cannot become comparable task value", async t => {
  const base = await original(t);
  const incompatible = await firstRequest(t, history(base, "tool", { otherCondition: true }));
  assert.equal(incompatible.picked, undefined);
  assert.ok(lines(incompatible.snapshot).every(line => line.includes("incomparable")));
  const matched = history(base, "tool");
  const withdrawn = await source({ ...matched, tombstones: [{ entityType: "observation", entityId: "checker:tool",
    boardSequence: matched.sequence, reason: "source withdrawn" }] }).snapshot(scope, signal);
  assert.ok(!JSON.stringify(withdrawn).includes("checker:tool"));
  assert.ok(!lines(withdrawn).some(line => line.includes("task+1")));
});

test("pending task evidence and negative pairs do not turn two delivered proposals into a gain", async t => {
  const base = await original(t);
  const pending = await firstRequest(t, history(base, "pending"));
  assert.equal(pending.picked, undefined);
  assert.ok(lines(pending.snapshot).every(line => line.includes("task? n0/1") && line.includes("proposal 1/1 wait?")));
  const worse = await firstRequest(t, history(base, "neither"));
  assert.equal(worse.picked, undefined);
  assert.ok(lines(worse.snapshot).every(line => line.includes("task-1") && line.includes("proposal 1/1 wait?")));
});

test("use one effective revision, withhold a withdrawn correction and isolate an invalid measurement", async t => {
  const prior = history(await original(t), "tool");
  const fact = prior.rewardV2Facts!.find(row => row.id === "pair:tool")!;
  const stored = JSON.parse(fact.payloadJson);
  const id = "correction:tool";
  const correction = { ...stored, measurement: { ...stored.measurement, supersedes: fact.id, id,
    sourceRef: "checker:correction", candidateUtility: 0, baselineUtility: 1 } };
  function revise(payloadJson: string) {
    const written = reduce(prior, { type: "record_reward_v2_fact", expectedSequence: prior.sequence, issuedAt: at,
      commandId: id, fact: { id, scope, kind: "feedback", algorithmVersion: fact.algorithmVersion, payloadJson } });
    assert.ok(written.ok);
    return written.state;
  }
  const updated = revise(canonicalJson(correction));
  const corrected = await source(updated).snapshot(scope, signal);
  assert.match(lines(corrected)[0]!, /task-1 n1/);
  const revoked = await source({ ...updated, tombstones: [{ entityType: "observation", entityId: id,
    boardSequence: updated.sequence, reason: "withdrawn" }] }).snapshot(scope, signal);
  assert.match(lines(revoked)[0]!, /task unavailable/);
  assert.equal(lines(revoked)[1], lines(corrected)[1]);
  const broken = await source(revise("{}")).snapshot(scope, signal);
  assert.ok(lines(broken).every(line => line.includes("task unavailable")));
  assert.deepEqual(broken.sourceRefs, corrected.sourceRefs);
});

test("loss of a nomination stays local, without wakes, hidden reads or stale offers", async t => {
  const base = await original(t);
  const normal = await source(base).snapshot(scope, signal);
  const failed = await source(base, [{ ...ownerPorts[0]!, nominate: async () => { throw new Error("private failure"); } },
    ownerPorts[1]!]).snapshot(scope, signal);
  assert.deepEqual(failed.materials, normal.materials);
  assert.deepEqual(failed.sourceRefs, normal.sourceRefs);
  assert.equal(lines(failed)[1], lines(normal)[1]);
  assert.match(lines(failed)[0]!, /wait.*source/);
  assert.ok(!JSON.stringify(failed).includes("private failure"));
  const spent = await source(base).snapshot(scope, signal, { subjects: [], sourceRefs: normal.sourceRefs,
    consideredSourceRefs: normal.opportunities.map(row => row.sourceRef) });
  assert.equal(spent.sourceRefs.filter(ref => !normal.sourceRefs.includes(ref)).length, 0);
  assert.equal(spent.opportunities.length, 0);
});

test("cancellation, disabled learning, withdrawn task source and constrained source capacity", async t => {
  const base = await original(t);
  let entered = 0;
  const controller = new AbortController();
  const port = { ...ownerPorts[0]!, nominate: async () => { entered++; controller.abort(); return []; } };
  await assert.rejects(source(base, [port], () => false).snapshot(scope, signal), /collect_disabled/);
  assert.equal(entered, 0);
  await assert.rejects(source(base, [port]).snapshot(scope, controller.signal), /cancelled/);
  assert.equal(entered, 1);
  const revoked = await source({ ...history(base, "tool"), tombstones: [{ entityType: "observation", entityId: "input:schema",
    boardSequence: base.sequence, reason: "withdrawn" }] }).snapshot(scope, signal);
  assert.ok(lines(revoked).every(line => line.includes("withdrawn") && !line.includes("pair") && !line.includes("1/1")));
  const small = await source(base, ownerPorts, () => true, 2048).snapshot(scope, signal);
  const unchanged = await source(base, [], () => true, 2048).snapshot(scope, signal);
  assert.deepEqual(small.materials, unchanged.materials);
  assert.deepEqual(small.sourceRefs, unchanged.sourceRefs);
  assert.equal(small.hasMore, unchanged.hasMore);
  assert.deepEqual(small.opportunities.map(row => row.constraints[0]), unchanged.opportunities.map(row => row.constraints[0]));
  assert.ok(small.materials.reduce((n, item) => n + item.text.length, 0) <= 2048);
  for (const row of small.opportunities) assert.ok(Buffer.byteLength(row.constraints[1]!) <= 73);
});

test("resident driver sends both mounted owners once and a repeated wake spends nothing", async t => {
  const { boardRoot, native, handoff } = await nativeFixture(t);
  const options = { boardRoot, scope, enabled: () => true, now: () => at };
  const reported = await withBoardWriter(boardRoot, board => board.apply({ type: "coordinate_learning",
    action: handoff, commandId: "team-report", issuedAt: at }));
  assert.ok(reported.ok);
  const budget = await ensureCentralLearningBudget({ ...options, allowance, authorizationRef });
  assert.ok(budget.ok);
  const collaboration = createCentralCollaborationExecution({ ...options,
    control: { dispatch: async () => assert.fail("cannot run the worker") } });
  const mounted = createCentralRuntimeSource({ ...options, ports: [native, collaboration], toolWorkspaceId: workspace });
  const snapshot = await mounted.snapshot(scope, signal);
  const read = await createBoardReader(boardRoot).load();
  assert.ok(read.ok);
  assert.equal(read.state.sequence, budget.board.sequence);
  assert.deepEqual(read.state.centralLearningGrants, budget.board.centralLearningGrants);
  const bound = { ...options, budgetId: budget.rootRef.budgetId };
  const funding = createCentralAccountingFundingAtRoot({ ...bound, owner: { kind: "central_deliberation", ownerId: "comparison" } });
  const receipts = createCentralDeliberationReceiptsAtRoot(bound);
  const wires: string[] = [];
  const deliberation = createCentralModelDeliberation({ model, provider: controlled(wires, "action_tool"),
    outputMode: "action_tool", funding, receipts });
  const unused = async () => assert.fail("no additional action or consultation");
  const driver = createCentralLearningDriver({ ...options, source: mounted, deliberation,
    execution: { prepare: unused, consult: unused, execute: unused, recover: unused } });
  const input = { scope, signal, configuration: { schemaVersion: 1 as const, configurationRef: "config:resident",
    authorizationRef, allowance }, wake: { reason: "original_source_available", sourceRefs: snapshot.sourceRefs },
    publish() {} };
  const first = await driver.drive(input);
  assert.equal(wires.length, 1, first.reason);
  const message = JSON.parse(wires[0]!).messages.find((row: { content: string }) => row.content.includes("central_learning_public_input"));
  const rows: Choice[] = JSON.parse(message.content).opportunities;
  assert.deepEqual(rows.map(row => row.subject.domain), ["tool", "collaboration"]);
  assert.deepEqual(rows.map(row => row.constraints[1]), lines(snapshot));
  const again = await driver.drive(input);
  const after = await createBoardReader(boardRoot).load();
  assert.ok(after.ok);
  assert.deepEqual(after.state.centralLearningGrants, budget.board.centralLearningGrants);
  assert.deepEqual(after.state.learningIssues, budget.board.learningIssues);
  assert.equal(wires.length, 1, again.reason);
  const accounting = after.state.centralLearningBudgets![0]!.accounting!;
  assert.equal(accounting.length, 1);
  t.diagnostic(JSON.stringify({ mode: "resident", quoteBoardDelta: read.state.sequence - budget.board.sequence,
    publicInputChars: message.content.length, wireChars: wires[0]!.length, wireBytes: Buffer.byteLength(wires[0]!),
    reservedTokens: accounting[0]!.maxTokens, calls: wires.length, first: first.reason, again: again.reason, rows: lines(snapshot) }));
  assert.ok(lines(snapshot).every(line => line.includes("task? n0")));
});
