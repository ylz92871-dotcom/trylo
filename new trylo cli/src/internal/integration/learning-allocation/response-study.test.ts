import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { testScratchPath } from "../../testing/scratch.js";
import { createBoardReader, withBoardWriter } from "../../adapters/learning-store/file-event-store.js";
import type { CoordinationAction } from "../../learning/control/coordination-contract.js";
import { contentHashOf } from "../../learning/control/hash.js";
import { centralStageUnitId } from "../central-learning/stage-unit.js";
import { createRewardV2BoardPort } from "../reward/v2-board-port.js";
import { createTopicMeasurementSource, type TopicPairedOutcome } from "../learning-topics/measurement-source.js";
import * as allocation from "./index.js";
import type { CentralResponseStudy, CentralResponseReceipt, CentralTaskComparison } from "./index.js";

const scope = "workspace:response-study";
const controlsHash = contentHashOf(["checker:v1", "model:v1", "tools:v1", "permissions:v1", "budget:20", "initial-state:v1"]);
const experiment = { experimentRef: "experiment:strict", experimentVersion: "v1" };
const condition = allocation.centralResponseStudyCondition(experiment, controlsHash);
const now = () => "2026-12-12T00:00:00.000Z";
const target = { key: "policy:strict", utilityUnit: "pass", referenceKey: "heldout",
  baselineRuleKey: "no-new-learning", windowRef: "one-task", estimand: "learning_policy_response" } as const;
const protocol = { scope, ...experiment, conditionHash: condition,
  utilityUnit: target.utilityUnit, deltaBounds: { minimum: -1, maximum: 1, sourceRef: "checker:binary" },
  policyFamilyRef: "family:policy", familySourceRef: "host:equivalence" };

async function fixture(t: test.TestContext) {
  const boardRoot = await mkdtemp(testScratchPath("central-response-"));
  t.after(() => rm(boardRoot, { recursive: true, force: true }));
  const enabled = () => true;
  const app = allocation.createLearningAllocationApplication({ boardRoot, enabled, now });
  const read = async () => {
    const loaded = await createBoardReader(boardRoot).load();
    if (!loaded.ok) assert.fail(loaded.reason);
    return loaded.state;
  };
  const act = async (action: CoordinationAction) => {
    const result = await withBoardWriter(boardRoot, store => store.apply({ type: "coordinate_learning",
      commandId: contentHashOf(action), issuedAt: now(), action }));
    if (!result.ok) assert.fail(result.reason);
    return result.state;
  };
  await act({ kind: "open_budget", expectedSequence: 0, budget: { schemaVersion: 1, scope, budgetId: "budget",
    unit: "total_model_tokens", limits: { tokens: 100, calls: 5, steps: 5 }, authorizationRef: "explicit" } });

  const fund = async (name: string): Promise<CentralResponseStudy> => {
    const issueId = "issue:" + name, grantId = "grant:" + name, stageRef = "stage:" + name;
    const sourceReportId = "report:" + name, policyRef = "policy:v1", sourceRef = "source:" + name;
    await act({ kind: "report", issueId, scope, problemKey: issueId, report: { reportId: sourceReportId,
      source: { subsystem: "tool", taskId: name, versionId: "v1" }, facts: ["Synthetic task"], evidenceRefs: [sourceRef] } });
    const focused = await act({ kind: "decide", issueId, decision: "focused_learning", expectedRevision: 1,
      reason: "Controlled learning", sourceRefs: [sourceRef] });
    const board = await act({ kind: "fund", issueId, expectedRevision: 2, grantId, domain: "tool", budgetId: "budget",
      expectedSequence: focused.sequence, planRef: "plan:" + name, authorizationRef: "explicit",
      allowance: { schemaVersion: 2, unit: "total_model_tokens", maxTokens: 20, maxSteps: 1, maxCalls: 1, maxPromptChars: 100 } });
    const offer = { owner: { plane: "agent", domain: "tool" }, offerId: "offer:" + name, policyRef,
      reserve: { tokens: 20, calls: 1, steps: 1 }, maxPromptChars: 100 } as const;
    const objective = { instanceId: name, criterion: "proposal_delivered", definitionRef: "criterion",
      familyRef: "family", familySourceRef: sourceRef } as const;
    return { expectedSequence: board.sequence, decisionRef: "decision:" + name, target, protocol, controlsHash,
      taskHashes: [contentHashOf(name)], candidate: {
        opportunity: { opportunityId: name, scope, targetRef: target.key, instanceRef: stageRef, sourceRef, stage: "initial",
          conditionRef: condition, baselineRef: "frozen:" + name, windowRef: target.windowRef, offer },
        source: { issueId, grantId, sourceBindingRef: sourceRef, domainStage: { stageRef, policyRef, sourceReportId,
          kind: "initial", readiness: { kind: "ready", evidenceRefs: [sourceRef] } } },
        readiness: { kind: "ready", sourceRef, now: 1, nextHandoff: null }, target: { kind: "boundary-independent", sourceRef },
        fee: { kind: "hard-budget-only", sourceRef }, purpose: "focused_learning", objective },
      contrast: { kind: "policy", pending: { unitId: centralStageUnitId(grantId, stageRef), scope, conditionRef: condition,
        grantId, objective, stageRef, treatmentRef: allocation.centralPursuitTreatmentRef(offer),
        sourceRef, revisionRef: "original:" + name, outcome: "pending" } } };
  };

  async function save(outcome: TopicPairedOutcome) {
    const source = createTopicMeasurementSource({ boardRoot, enabled, policy: { ...protocol, conditionHash: outcome.conditionHash, futureUses: 1,
      experimentUnits: 1, utilityScale: 1, priorWeights: [1, 1, 1, 1], priorStrength: 1 },
      probe: { async run() { assert.fail("no probe"); }, async read() { assert.fail("no probe"); },
        async readFeedback() { return outcome; } } });
    const saved = await source.recordFeedback(outcome.sourceRef, new AbortController().signal);
    if (saved.status !== "recorded") assert.fail(saved.status);
    return saved.measurementId;
  }

  const register = async (study: CentralResponseStudy) => {
    const result = await app.registerResponse(study);
    if (result.status !== "registered") assert.fail(JSON.stringify(result));
    return result.receipt;
  };
  const report = async (receipt: CentralResponseReceipt) => {
    const result = allocation.reviewCentralResponseStudy(await read(), receipt);
    if (result.status !== "ready") assert.fail(result.reason);
    return result;
  };
  return { app, boardRoot, read, act, fund, register, report, save };
}

function deployment(study: CentralResponseStudy, resultRef = "asset:v1"): CentralResponseStudy {
  const conditionHash = allocation.centralResponseStudyCondition(experiment, controlsHash, resultRef);
  const opportunity = { ...study.candidate.opportunity, conditionRef: conditionHash };
  return { ...study, candidate: { ...study.candidate, opportunity }, protocol: { ...protocol, conditionHash },
    target: { ...target, estimand: "deployment_response" },
    contrast: { kind: "deployment", resultRef, adoptionRef: "use:a", unitId: "deployed:a" } };
}

function pair(name: string, actual: string, baseline: string): CentralTaskComparison {
  const taskHash = contentHashOf(name);
  const check = (answer: string) => ({ taskHash, controlsHash, utility: Number(answer === "42") });
  return { sourceRef: "checker:" + name, baseline: { ...check(baseline), versionRef: "frozen:" + name },
    candidate: check(actual), adoption: { kind: "used", versionRef: "asset:v1", useRef: "use:" + name }, fullStudyCost: 8 };
}

test("a funded stage alone cannot register twice, change its baseline, or register after assignment", async t => {
  const fx = await fixture(t), study = await fx.fund("a"), before = await fx.read();
  const result = allocation.planCentralResponseStudy(before, study);
  if (result.status !== "ready") assert.fail(result.reason);
  const port = createRewardV2BoardPort(fx.boardRoot, () => true);
  await port.append(before.sequence, result.facts[1]!);
  const assigned = await fx.read();
  assert.equal((await fx.app.registerResponse(study)).status, "stale");
  assert.equal(allocation.planCentralResponseStudy(assigned, { ...study, expectedSequence: assigned.sequence }).status, "invalid");
  assert.equal((await fx.read()).sequence, assigned.sequence);
});

test("collection, cancellation, duplicate task and partial CAS never create an unearned label", async t => {
  const fx = await fixture(t), study = await fx.fund("a"), before = await fx.read();
  const off = allocation.createLearningAllocationApplication({ boardRoot: fx.boardRoot, now });
  assert.equal((await off.registerResponse(study)).status, "disabled");
  assert.equal((await fx.app.registerResponse(study, AbortSignal.abort())).status, "cancelled");
  assert.equal((await fx.app.registerResponse({ ...study, taskHashes: [...study.taskHashes, ...study.taskHashes] })).status, "invalid");
  assert.equal((await fx.read()).sequence, before.sequence);
  const plan = allocation.planCentralResponseStudy(before, study);
  if (plan.status !== "ready") assert.fail(plan.reason);
  await createRewardV2BoardPort(fx.boardRoot, () => true).append(before.sequence, plan.facts[0]!);
  assert.equal((await fx.report(plan.receipt)).observedGross, null);
  assert.equal(allocation.buildCentralResponseFeedback(await fx.read(), plan.receipt, pair("a", "42", "0")).status, "invalid");
  const changed = { ...study, candidate: { ...study.candidate, opportunity: { ...study.candidate.opportunity, baselineRef: "changed" } } };
  assert.equal((await fx.app.registerResponse(changed)).status, "stale");
  const receipt = await fx.register(study);
  assert.deepEqual(receipt, plan.receipt);
  assert.equal((await fx.read()).sequence, before.sequence + 2);
  assert.equal((await fx.app.registerResponse(study)).status, "previous");
  const next = await fx.fund("b");
  assert.equal((await fx.app.registerResponse({ ...next, taskHashes: study.taskHashes })).status, "invalid");
});

test("WS1 late acceptance scores the frozen forecast only once and a correction replaces its error", async t => {
  const fx = await fixture(t);
  const submit = async (receipt: CentralResponseReceipt, comparison: CentralTaskComparison) => {
    const actual = allocation.buildCentralResponseFeedback(await fx.read(), receipt, comparison);
    if (actual.status !== "ready") assert.fail(actual.reason);
    return { raw: actual.value.measurementId, saved: await fx.save(actual.value) };
  };
  const first = await fx.register(await fx.fund("a"));
  assert.equal((await fx.report(first)).observedGross, null);
  await submit(first, pair("a", "42", "0"));
  assert.equal((await fx.report(first)).observedGross, 1);
  assert.equal((await fx.report(first)).forecastError, null);

  const second = await fx.register(await fx.fund("b"));
  assert.equal(second.manifest.prediction?.mean, .25);
  const late = pair("b", "0", "42");
  const unobserved = { ...late, candidate: { ...late.candidate, utility: null }, adoption: { kind: "unknown" as const } };
  await submit(second, unobserved);
  assert.equal((await fx.report(second)).forecastError, null);
  const accepted = { ...late, supersedes: late.baseline.taskHash };
  const id = await submit(second, accepted);
  const report = await fx.report(second);
  assert.equal(report.observedGross, -1);
  assert.equal(report.forecastError, -1.25);
  assert.equal(report.latestSequence, (await fx.read()).sequence);
  assert.equal(report.members[0]?.adoption?.kind, "used");
  assert.equal((await fx.report(first)).observedGross, 1);

  const correction = { ...pair("b", "42", "42"), supersedes: id.raw };
  await submit(second, correction);
  assert.equal((await fx.report(second)).forecastError, -.25);
});

test("protocol drift, false use and incomplete bills are not task gains", async t => {
  const fx = await fixture(t), study = await fx.fund("a"), receipt = await fx.register(study);
  const good = pair("a", "42", "0");
  const before = await fx.read();
  for (const invalid of [{ ...good, sourceRef: "model:self" }, { ...good, baseline: { ...good.baseline, versionRef: "other" } },
    { ...good, candidate: { ...good.candidate, taskHash: contentHashOf("other") } },
    { ...good, candidate: { ...good.candidate, controlsHash: contentHashOf("budget:21") } }]) {
    assert.equal(allocation.buildCentralResponseFeedback(before, receipt, invalid).status, "invalid");
  }
  const edited = { ...receipt, manifest: { ...receipt.manifest, controlsHash: contentHashOf("late") } };
  assert.equal(allocation.reviewCentralResponseStudy(before, edited).status, "invalid");
  const unused = allocation.buildCentralResponseFeedback(before, receipt, { ...good, adoption: { kind: "unused" } });
  if (unused.status !== "ready") assert.fail(unused.reason);
  await fx.save(unused.value);
  const report = await fx.report(receipt);
  assert.equal(report.members[0]?.adoption?.kind, "unused");
  assert.equal(report.observedGross, 1);
  assert.equal(report.learning, null);
  assert.equal(report.maintenance, null);
});

test("withdrawal of a previously used asset retires the entire comparison including corrections", async t => {
  const fx = await fixture(t), receipt = await fx.register(await fx.fund("a"));
  const feedback = allocation.buildCentralResponseFeedback(await fx.read(), receipt, pair("a", "42", "0"));
  if (feedback.status !== "ready") assert.fail(feedback.reason);
  await fx.save(feedback.value);
  const before = await fx.read();
  const withdrawn = { ...before, sequence: before.sequence + 1, tombstones: [{ entityId: "asset:v1",
    entityType: "asset" as const, boardSequence: before.sequence + 1, reason: "withdrawn" }] };
  const result = allocation.reviewCentralResponseStudy(withdrawn, receipt);
  if (result.status !== "ready") assert.fail(result.reason);
  assert.equal(result.observedGross, null);
  assert.equal(result.members[0]?.adoption, null);
  assert.equal(result.reason, "response_window_withdrawn");
});

test("deployment-only evidence requires the registered version and adoption; pending arms do not invent costs", async t => {
  const fx = await fixture(t), study = await fx.fund("a");
  const deployed = deployment(study);
  const receipt = await fx.register(deployed);
  const board = await fx.read(), original = pair("a", "42", "0");
  for (const adoption of [{ kind: "unused" }, { kind: "used", versionRef: "asset:v2", useRef: "use:a" },
    { kind: "used", versionRef: "asset:v1", useRef: "use:b" }] as const) {
    assert.equal(allocation.buildCentralResponseFeedback(board, receipt, { ...original, adoption }).status, "invalid");
  }
  const missing = allocation.buildCentralResponseFeedback(board, receipt, { ...original, fullStudyCost: null });
  if (missing.status !== "ready") assert.fail(missing.reason);
  await fx.save(missing.value);
  const report = await fx.report(receipt);
  assert.equal(report.estimand, "deployment_response");
  assert.equal(report.observedGross, null);
  assert.equal(report.members[0]?.reason, "study_cost_unknown");
  const correction = allocation.buildCentralResponseFeedback(await fx.read(), receipt,
    { ...original, supersedes: missing.value.measurementId });
  if (correction.status !== "ready") assert.fail(correction.reason);
  await fx.save(correction.value);
  assert.equal((await fx.report(receipt)).observedGross, 1);
});

test("repeated non-use is distinct from a missing receipt and does not turn a paid reservation into a bill", async t => {
  const fx = await fixture(t), study = await fx.fund("a");
  const hashes = ["a", "b", "c"].map(value => contentHashOf(value));
  const receipt = await fx.register({ ...study, taskHashes: hashes, target: { ...target, windowRef: "three" },
    candidate: { ...study.candidate, opportunity: { ...study.candidate.opportunity, windowRef: "three" } } });
  const grant = (await fx.read()).centralLearningGrants![0]!;
  await fx.act({ kind: "claim", jobId: grant.jobId, claimId: "claim", ownerId: "worker",
    expectedAttempt: 0, expiresAt: "2026-12-12T00:01:00.000Z" });
  await fx.act({ kind: "reserve", claimId: "claim", grantId: grant.grantId, reservationId: "unknown", maxTokens: 20 });
  await fx.act({ kind: "settle", grantId: grant.grantId, reservationId: "unknown", usage: { kind: "unknown", reason: "missing" } });
  for (const name of ["a", "b"]) {
    const actual = pair(name, "42", "42");
    const outcome = allocation.buildCentralResponseFeedback(await fx.read(), receipt,
      { ...actual, baseline: { ...actual.baseline, versionRef: "frozen:a" }, adoption: { kind: "unused" } });
    if (outcome.status !== "ready") assert.fail(outcome.reason);
    await fx.save(outcome.value);
  }
  const result = allocation.reviewCentralResponseStudy(await fx.read(), receipt, {
    learning: { reservationIds: ["unknown"], boundary: { kind: "complete" }, sourceRef: "worker" },
    maintenance: { tokens: 4, sourceRef: "upkeep" } });
  if (result.status !== "ready") assert.fail(result.reason);
  assert.equal(result.learning?.status, "unknown");
  assert.equal(result.maintenance?.tokens, 4);
  assert.equal(result.observedGross, null);
  assert.deepEqual(result.usage, { used: 0, unused: 2, unknown: 1 });
});

test("a reused WS1 task with an unrelated manifest cannot be scored", async t => {
  const fx = await fixture(t), receipt = await fx.register(await fx.fund("a"));
  const feedback = allocation.buildCentralResponseFeedback(await fx.read(), receipt, pair("a", "42", "0"));
  if (feedback.status !== "ready") assert.fail(feedback.reason);
  await fx.save({ ...feedback.value, decisionBasisHash: contentHashOf("unrelated") });
  assert.deepEqual(allocation.reviewCentralResponseStudy(await fx.read(), receipt),
    { status: "invalid", reason: "response_study_manifest_mismatch" });
});

test("a known adoption cannot be reclassified as a future deployment experiment", async t => {
  const fx = await fixture(t), study = await fx.fund("a"), before = await fx.read();
  const deployed = deployment(study);
  const after = { ...before, toolUses: [{ schemaVersion: 1 as const, useId: "use:a", scope, workspaceId: "workspace",
    versionId: "asset:v1", sessionId: "isolated", toolCallId: "one", contentHash: condition, inputHash: condition,
    outputHash: condition, execution: "returned" as const, quality: "unverified" as const, occurredAt: now() }] };
  assert.equal(allocation.planCentralResponseStudy(after, deployed).status, "invalid");
});

test("a genuine checker result cannot move to a neighboring member of the same frozen batch", async t => {
  const fx = await fixture(t), study = await fx.fund("a");
  const receipt = await fx.register({ ...study, taskHashes: [contentHashOf("a"), contentHashOf("b")],
    target: { ...target, windowRef: "two" },
    candidate: { ...study.candidate, opportunity: { ...study.candidate.opportunity, windowRef: "two" } } });
  const feedback = allocation.buildCentralResponseFeedback(await fx.read(), receipt, pair("a", "42", "0"));
  if (feedback.status !== "ready") assert.fail(feedback.reason);
  await fx.save({ ...feedback.value, measurementId: contentHashOf("b") });
  assert.deepEqual(allocation.reviewCentralResponseStudy(await fx.read(), receipt),
    { status: "invalid", reason: "response_study_manifest_mismatch" });
});

test("a different model budget requires a fresh condition, and one use is not two deployments", async t => {
  const fx = await fixture(t), study = await fx.fund("a"), board = await fx.read();
  const changed = allocation.planCentralResponseStudy(board, { ...study, controlsHash: contentHashOf("budget:21") });
  assert.equal(changed.status, "invalid");
  const deployed = deployment(study);
  assert.equal(allocation.planCentralResponseStudy(board,
    { ...deployed, taskHashes: [...study.taskHashes, contentHashOf("b")] }).status, "invalid");
  await fx.register(deployed);
  const after = await fx.read();
  assert.equal(allocation.planCentralResponseStudy(after, { ...deployed, expectedSequence: after.sequence,
    contrast: { kind: "deployment", resultRef: "asset:v1", adoptionRef: "use:a", unitId: "other" },
    taskHashes: [contentHashOf("other")] }).status, "invalid");
});

test("replacing a deployed version requires its own condition before any new use", async t => {
  const fx = await fixture(t), study = await fx.fund("a"), board = await fx.read();
  const current = deployment(study), replacement = deployment(study, "asset:v2");
  assert.equal(allocation.planCentralResponseStudy(board, { ...current, contrast: replacement.contrast }).status, "invalid");
  assert.notEqual(replacement.protocol.conditionHash, current.protocol.conditionHash);
  assert.equal(allocation.planCentralResponseStudy(board, replacement).status, "ready");
});

test("a second assignment cannot change the size of a fixed response window and break future forecasts", async t => {
  const fx = await fixture(t);
  await fx.register(await fx.fund("a"));
  const next = await fx.fund("b"), before = await fx.read();
  const taskHashes = [...next.taskHashes, contentHashOf("c")];
  assert.equal((await fx.app.registerResponse({ ...next, taskHashes })).status, "invalid");
  assert.equal((await fx.read()).sequence, before.sequence);
  const other = { ...next, taskHashes, target: { ...next.target, windowRef: "two" },
    candidate: { ...next.candidate, opportunity: { ...next.candidate.opportunity, windowRef: "two" } } };
  assert.equal(allocation.planCentralResponseStudy(before, other).status, "ready");
});
