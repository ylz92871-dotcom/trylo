import assert from "node:assert/strict";
import test from "node:test";
import { commitLearningAllocation } from "../../learning/control/allocation-application.js";
import { centralBudgetProjection } from "../../learning/control/central-budget-state.js";
import type { BoardCommand } from "../../learning/control/commands.js";
import type { CoordinationAction } from "../../learning/control/coordination-contract.js";
import { canonicalJson, contentHashOf } from "../../learning/control/hash.js";
import { reduce } from "../../learning/control/reducer.js";
import { emptyBoardState } from "../../learning/control/state.js";
import type { BoardStore } from "../../learning/control/store-port.js";
import type { RewardV2Draft } from "../../learning/reward/v2-facts.js";
import { centralStageUnitId } from "../central-learning/stage-unit.js";
import * as allocation from "./index.js";
import type { CentralPursuitCandidate, CentralResponseProtocol, CentralResponseTarget,
  CentralResponseReceipt, CentralResponseStudy, CentralTaskComparison } from "./index.js";

const scope = "workspace:response-rounds", budgetId = "shared", authorizationRef = "host:controlled-study";
const now = () => "2026-12-12T00:00:00.000Z";
const target: CentralResponseTarget = { key: "preservation", estimand: "learning_policy_response", utilityUnit: "pass",
  referenceKey: "heldout", baselineRuleKey: "frozen-trim", windowRef: "six-tasks" };
const controlsHash = contentHashOf(["exact-suffix:v1", "no-tools", "text:v1", "single-attempt", "cap:100"]);
const experiment = { experimentRef: "suffix-pair", experimentVersion: "v1" };
const conditionRef = allocation.centralResponseStudyCondition(experiment, controlsHash);
const baselineRef = "trim:v1", reserve = { tokens: 100, calls: 1, steps: 1 };
const allowance = { schemaVersion: 2, unit: "total_model_tokens", maxTokens: 100,
  maxCalls: 1, maxSteps: 1, maxPromptChars: 1000 } as const;

type Strategy = "incumbent" | "explore";
type Direction = "early" | "frequent" | "rare";
const owners = { early: "tool", frequent: "skill", rare: "workflow" } as const;
// Synthetic receipts. Only the learning call is charged against the shared learning root.
const prices = { early: { study: 55, upkeep: 10 }, frequent: { study: 35, upkeep: 4 }, rare: { study: 60, upkeep: 8 } };

function tasks(round: number) {
  return ["alpha", "beta", "gamma", " left", "right ", " left, right "].map((expected, i) => {
    const line = (10 * (round - 1) + i + 1) + "," + expected;
    return { line, expected, taskHash: contentHashOf(line) };
  });
}

// Implementations see just the input. The checker retains the original field, including whitespace.
// A fixed one-digit key works early and silently breaks when the input distribution shifts.
function extract(line: string, direction: Direction | "baseline") {
  const suffix = line.slice(line.indexOf(",") + 1);
  switch (direction) {
    case "early": return line.slice(2).split(",")[0]!;
    case "frequent": return suffix.trimEnd();
    case "rare": return suffix;
    case "baseline": return suffix.trim();
  }
}

function fixture() {
  let board = emptyBoardState();
  const apply = (command: BoardCommand) => {
    const result = reduce(board, command);
    if (!result.ok) assert.fail(result.reason);
    board = result.state;
    return result;
  };
  const coordinate = (action: CoordinationAction) => apply({ type: "coordinate_learning",
    commandId: "round:" + board.sequence, issuedAt: now(), action });
  const append = (fact: RewardV2Draft) => apply({ type: "record_reward_v2_fact",
    commandId: "receipt:" + board.sequence, issuedAt: now(), expectedSequence: board.sequence, fact });
  const store: BoardStore = {
    async load() { return { ok: true, generation: 0, state: board }; },
    async apply(command) { return apply(command); },
    async snapshot() { assert.fail("no snapshot expected"); },
    async compact() { assert.fail("no compaction expected"); },
    async close() { /* In-memory fixture has no handles. */ },
  };

  coordinate({ kind: "open_budget", expectedSequence: 0, budget: { budgetId, schemaVersion: 1, scope,
    unit: "total_model_tokens", limits: { tokens: 900, calls: 9, steps: 9 }, authorizationRef } });
  return { get board() { return board; }, coordinate, append, store };
}

type Fixture = ReturnType<typeof fixture>;

function prepare(fx: Fixture, round: number, direction: Direction): CentralPursuitCandidate {
  const id = direction + "-" + round, issueId = "issue:" + id, stageRef = "stage:" + id;
  const policyRef = "policy:" + direction, sourceRef = "stage-source:" + id, reportId = "report:" + id;
  const domain = owners[direction];
  fx.coordinate({ kind: "report", scope, issueId, problemKey: issueId, report: { reportId,
    source: { subsystem: domain, taskId: id, versionId: policyRef },
    facts: ["Preserve the entire suffix after the first comma."], evidenceRefs: [sourceRef] } });
  fx.coordinate({ kind: "decide", issueId, expectedRevision: 1, decision: "focused_learning",
    reason: "Controlled trial", sourceRefs: [sourceRef] });

  return { opportunity: { opportunityId: direction, scope, targetRef: target.key, instanceRef: stageRef,
    sourceRef, stage: "initial", conditionRef, baselineRef, windowRef: target.windowRef,
    offer: { offerId: "offer:" + id, policyRef, owner: { plane: "agent", domain }, reserve, maxPromptChars: allowance.maxPromptChars } },
    source: { issueId, grantId: "grant:" + id, sourceBindingRef: sourceRef, domainStage: {
      stageRef, policyRef, kind: "initial", sourceReportId: reportId, readiness: { kind: "ready", evidenceRefs: [sourceRef] } } },
    target: { kind: "boundary-independent", sourceRef }, fee: { kind: "hard-budget-only", sourceRef: budgetId },
    readiness: { kind: "ready", sourceRef, now: round, nextHandoff: null }, purpose: "focused_learning",
    objective: { instanceId: id, criterion: "proposal_delivered", definitionRef: "proposal",
      familyRef: policyRef, familySourceRef: "source:" + policyRef } };
}

function advise(fx: Fixture, candidates: readonly CentralPursuitCandidate[]) {
  const decision = allocation.decideCentralLearningWithEvidence({ schemaVersion: 1, board: fx.board, candidates, horizon: 1,
    basis: { scope, boardSequence: fx.board.sequence, budgetId, utilityUnit: "qualified_objective_completions",
      valuationRef: "controlled:comparison" } });
  if (decision.status !== "decided") assert.fail(decision.reason);
  return decision;
}

// Test-only central choices. Both use the same numerical adviser once every option has history.
// Neither chooser sees the current round's tasks, outcomes, prices or hindsight alternatives.
function choose(fx: Fixture, candidates: readonly CentralPursuitCandidate[], strategy: Strategy) {
  const all = advise(fx, candidates);
  const cold = all.responseEvidence.find(row => !row.observed && !row.pending);
  if (!cold) return all;

  const untried = () => advise(fx, candidates.filter(row => row.opportunity.opportunityId === cold.opportunityId));
  if (strategy === "explore") return untried();
  const known = candidates.filter(row => all.responseEvidence.some(item =>
    item.opportunityId === row.opportunity.opportunityId && item.observed > 0));
  if (!known.length) return untried();
  const incumbent = advise(fx, known);
  return incumbent.nextStep.kind === "fund_and_dispatch" ? incumbent : untried();
}

async function fund(fx: Fixture, decision: ReturnType<typeof advise>) {
  const next = decision.nextStep;
  if (next.kind !== "fund_and_dispatch" || !next.application) assert.fail("expected a real funding proposal");
  const { candidate, stage } = next.evaluation;
  if (stage.status !== "ready") assert.fail(stage.status);
  const { offer } = candidate.opportunity;
  const binding = { offerId: offer.offerId, offerHash: contentHashOf(offer), policyRef: offer.policyRef,
    sourceBindingRef: stage.sourceBindingRef, authorizedAllowance: allowance, issueId: stage.issueId,
    expectedIssueRevision: stage.expectedIssueRevision, grantId: stage.grantId, mode: stage.mode, chargedAtBasis: stage.chargedAtBasis };
  const result = await commitLearningAllocation({ store: fx.store, now, enabled: () => true },
    { ...next.application, authorizationRef, bindingsJson: JSON.stringify([binding]) });
  if (result.status !== "committed") assert.fail(JSON.stringify(result));
  assert.equal(fx.board.centralLearningGrants?.at(-1)?.grantId, stage.grantId);
  return candidate;
}

function register(fx: Fixture, candidate: CentralPursuitCandidate, decisionRef: string, taskHashes: readonly string[]) {
  const { grantId } = candidate.source;
  const { instanceRef: stageRef, sourceRef, offer } = candidate.opportunity;
  const protocol: CentralResponseProtocol = { scope, ...experiment,
    conditionHash: conditionRef, utilityUnit: target.utilityUnit, policyFamilyRef: offer.policyRef,
    familySourceRef: "source:" + offer.policyRef, deltaBounds: { minimum: -1, maximum: 1, sourceRef: "checker:exact" } };
  const unitId = centralStageUnitId(grantId, stageRef);
  const study: CentralResponseStudy = { expectedSequence: fx.board.sequence, decisionRef, candidate, target,
    protocol, taskHashes, controlsHash, contrast: { kind: "policy", pending: { unitId, grantId, scope, conditionRef,
      stageRef, sourceRef, treatmentRef: allocation.centralPursuitTreatmentRef(offer), objective: candidate.objective,
      outcome: "pending", revisionRef: "assignment:" + stageRef } } };
  const plan = allocation.planCentralResponseStudy(fx.board, study);
  if (plan.status !== "ready") assert.fail(plan.reason);
  plan.facts.forEach(fx.append);
  const records = allocation.centralResponseRegistrationsOf(fx.board, scope);
  if (records.status !== "ready") assert.fail(records.reason);
  const window = records.value.find(row => row.window.unitId === unitId)!.window;
  assert.equal(window.registeredAtSequence, study.expectedSequence + 1);
  return { receipt: plan.receipt, ids: window.measurementIds };
}

function execute(fx: Fixture, direction: Direction) {
  const { jobId, grantId } = fx.board.centralLearningGrants!.at(-1)!;
  const claimId = "claim:" + grantId, reservationId = "reservation:" + grantId;
  fx.coordinate({ kind: "claim", expectedAttempt: 0, jobId, claimId, ownerId: "fixture", expiresAt: "2026-12-12T00:01:00.000Z" });
  fx.coordinate({ kind: "reserve", grantId, claimId, reservationId, maxTokens: allowance.maxTokens });
  fx.coordinate({ kind: "settle", grantId, reservationId, usage: { kind: "reported", totalTokens: prices[direction].study } });
  fx.coordinate({ kind: "finish", jobId, claimId, result: { kind: "completed", resultRefs: ["asset:" + grantId] } });
  return { learning: { reservationIds: [reservationId], boundary: { kind: "complete" as const }, sourceRef: reservationId },
    maintenance: { tokens: prices[direction].upkeep, sourceRef: "maintenance:" + grantId } };
}

function verifyPair(fx: Fixture, receipt: CentralResponseReceipt, id: string,
  pair: CentralTaskComparison) {
  const feedback = allocation.buildCentralResponseFeedback(fx.board, receipt, pair);
  if (feedback.status !== "ready") assert.fail(feedback.reason);
  // The file-backed WS1 writer is exercised separately in response-study.test.
  const { measurementId, provenanceJson, ...row } = feedback.value;
  assert.equal(row.decisionBasisHash, receipt.manifestHash);
  assert.equal(measurementId, pair.baseline.taskHash);
  const provenance = provenanceJson ? { provenanceJson, provenanceHash: contentHashOf(JSON.parse(provenanceJson)) } : {};
  fx.append({ id, scope, kind: "feedback", algorithmVersion: "ws1-paired-measurement-v1",
    payloadJson: canonicalJson({ schemaVersion: 1, type: "ws1_paired_measurement", observationBinding: null,
      measurement: { ...row, id, ...provenance } }) });
}

async function run(strategy: Strategy, firstDelivery: "original" | "trimmed", rounds: number) {
  const fx = fixture(), history = [];
  let failures = 0, opportunityLoss = 0, upkeep = 0;
  for (let round = 1; round <= rounds; round++) {
    const available: Direction[] = ["early", "frequent"];
    if ([4, 5, 9].includes(round)) available.push("rare");
    const options = available.map(direction => prepare(fx, round, direction));
    const decision = choose(fx, options, strategy);
    const candidate = await fund(fx, decision);
    const direction = available.find(key => key === candidate.opportunity.opportunityId)!;
    const batch = tasks(round);
    const { receipt, ids } = register(fx, candidate, decision.decisionRef, batch.map(task => task.taskHash));
    const costs = execute(fx, direction);

    let passed = 0, baselinePasses = 0;
    for (const [i, { line, expected, taskHash }] of batch.entries()) {
      const answer = extract(line, direction);
      const delivery = round === 1 && firstDelivery === "trimmed" ? answer.trim() : answer;
      const check = (value: string) => ({ taskHash, controlsHash, utility: Number(value === expected) });
      const baseline = check(extract(line, "baseline")), actual = check(delivery);
      const grantId = candidate.source.grantId;
      verifyPair(fx, receipt, ids[i]!, { baseline: { ...baseline, versionRef: baselineRef }, candidate: actual,
        sourceRef: "checker:" + taskHash, adoption: { kind: "used", versionRef: "asset:" + grantId, useRef: "use:" + taskHash },
        fullStudyCost: i === 0 ? prices[direction].study : 0 });
      passed += actual.utility;
      baselinePasses += baseline.utility;
    }

    const report = allocation.reviewCentralResponseStudy(fx.board, receipt, costs);
    if (report.status !== "ready") assert.fail(report.reason);
    assert.equal(report.observedGross, passed - baselinePasses);
    assert.equal(baselinePasses, 3);
    // Only this scorer sees the counterfactual outputs. Loss is forgone accepted tasks, not money.
    const best = Math.max(baselinePasses, ...available.map(option =>
      batch.filter(task => extract(task.line, option) === task.expected).length));
    failures += batch.length - passed;
    opportunityLoss += best - passed;
    if (report.learning?.status !== "reported" || !report.maintenance) assert.fail("missing study receipts");
    assert.equal(report.learning.resources.tokens, prices[direction].study);
    upkeep += report.maintenance.tokens;
    const budget = centralBudgetProjection(fx.board, budgetId)!;
    assert.equal(budget.occupied.calls, round);
    assert.ok(budget.available.tokens >= 0);
    const early = decision.responseEvidence.find(row => row.opportunityId === "early");
    history.push({ strategy, round, direction, mode: decision.mode, gross: report.observedGross,
      earlyLosses: early?.losses ?? null, earlyObservedGross: early?.observedGross ?? null,
      forecastError: report.forecastError, learning: budget.occupied.tokens, upkeep, failures, opportunityLoss });
  }
  return history;
}

test("controlled equal-budget rounds reveal harmful transfer and the opportunity cost of skipping exploration", async t => {
  const incumbent = await run("incumbent", "original", 9);
  const exploration = await run("explore", "original", 9);
  for (const row of [...incumbent, ...exploration]) t.diagnostic(JSON.stringify(row));
  assert.deepEqual(incumbent.map(row => row.direction), ["early", "early", ...Array(7).fill("frequent")]);
  assert.deepEqual(exploration.map(row => row.direction), ["early", "frequent", "early", "rare", "rare",
    "frequent", "frequent", "frequent", "rare"]);
  assert.equal(exploration[2]!.mode, "economic_response");
  assert.equal(exploration[2]!.gross, -3);
  assert.ok((exploration[2]!.forecastError ?? 0) < -3);
  assert.equal(exploration[5]!.mode, "economic_response");
  assert.equal(exploration[5]!.earlyLosses, 1);
  assert.equal(exploration[5]!.earlyObservedGross, -1);
  const totals = [incumbent, exploration].map(rows => {
    const { learning, upkeep, failures, opportunityLoss } = rows.at(-1)!;
    return { learning, upkeep, failures, opportunityLoss };
  });
  assert.deepEqual(totals, [{ learning: 355, upkeep: 48, failures: 21, opportunityLoss: 10 },
    { learning: 430, upkeep: 60, failures: 15, opportunityLoss: 4 }]);
});

test("changing only the first delivered answer set flips the next economic recommendation and committed grant", async () => {
  const original = await run("explore", "original", 3), trimmed = await run("explore", "trimmed", 3);
  assert.deepEqual(original.slice(0, 2).map(row => row.learning), trimmed.slice(0, 2).map(row => row.learning));
  assert.deepEqual([original[0]!.gross, trimmed[0]!.gross], [2, 0]);
  assert.equal(original[2]!.mode, "economic_response");
  assert.equal(trimmed[2]!.mode, "economic_response");
  assert.deepEqual([original[2]!.direction, trimmed[2]!.direction], ["early", "frequent"]);
});
