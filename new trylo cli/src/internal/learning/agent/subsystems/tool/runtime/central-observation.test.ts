import assert from "node:assert/strict";
import test from "node:test";
import { canonicalJson, contentHashOf } from "../../../../control/hash.js";
import { centralMaterialFromPage } from "../../../../../integration/central-learning/deliberation-material.js";
import { buildCentralRuntimeRecord, emptyCentralRuntimeState, initialCentralRuntimeRef } from "../../../../central/runtime/records.js";
import type { CentralRuntimeMaterial } from "../../../../central/runtime/contracts.js";
import { toolLearningInputFingerprint } from "./pipeline-planning.js";
import { waitingToolJobReady } from "./pipeline-queue.js";
import { emptyBoardState, type BoardState } from "../../../../control/state.js";
import type { LearningJob } from "../../../../control/contracts.js";
import type { CentralLearningGrant, LearningIssue } from "../../../../control/coordination-contract.js";
import { toolLearningDecisionVersionId } from "../domain/evolution/decision-identity.js";
import { toolLearningFundingClaimId, toolLearningFundingIdentity } from "../domain/evolution/funding-identity.js";
import { planVersionId, resultVersionId, toolLearningJobId, type ToolLearningPlan } from "../domain/evolution/pipeline.js";
import type { ManagedToolStage } from "./central-learning.js";
import { readToolStageEvidenceRequest } from "./central-observation.js";
import { selectToolFocusedSource, toolCentralStageIdentity } from "./central-source.js";

const at = "2026-12-12T00:00:00.000Z";
const options = { scope: "test:tools", centralScope: "test:workspace", modelRef: "test:planner", mode: "manual" } as const;

function archive(state: BoardState, versionId: string, content: unknown): BoardState {
  const proposalId = `test:${versionId}`, scope = options.scope;
  return { ...state,
    assets: [...state.assets, { versionId, content, contentHash: contentHashOf(content), scope, kind: "workflow", source: "inferred",
      schemaVersion: 1, createdAt: at, createdFromProposalId: proposalId }],
    proposals: [...state.proposals, { proposalId, domain: "tool", scope, assetKind: "workflow", candidateRef: versionId,
      hypothesis: "Test planning", observationRefs: [], risk: "low", requiredVerifiers: [], requestedAuthorities: [],
      source: "inferred", lifecycle: "evaluating" }] };
}

/** In-memory original planning checkpoint. No Board writer, model or approval. */
function fixture(context?: { readonly ref: string; readonly text: string }) {
  const { scope, centralScope } = options;
  const plan: ToolLearningPlan = { type: "tool_learning_plan", schemaVersion: 1, scope, capability: "Normalize IDs", createdAt: at,
    trigger: { runId: "run", proposalKey: "normalize", action: "user_requested", evidenceRefs: ["task"] } };
  const jobId = toolLearningJobId(plan), { issueId, grantId } = toolLearningFundingIdentity(plan);
  const job: LearningJob = { jobId, domain: "tool", scope, observationId: "task", dedupeKey: "normalize", state: "waiting_evidence",
    attempt: 1, maxAttempts: 3, breakerOpen: false };
  const issue: LearningIssue = { schemaVersion: 1, issueId, grantId, jobId: "managed", scope: centralScope, problemKey: "normalize",
    revision: 3, createdAt: at, updatedAt: at, reports: [{ reportId: "report", facts: [planVersionId(jobId)], evidenceRefs: ["task"],
      source: { subsystem: "tool", taskId: plan.trigger.runId, versionId: jobId } }],
    decision: { kind: "focused_learning", revision: 2, decidedAt: at, reason: "Inspect the contract", sourceRefs: ["task"] } };
  const reserve = { tokens: 2000, calls: 1, steps: 1 }, maxPromptChars = 12000;
  const receipt = { claimId: toolLearningFundingClaimId(plan, jobId, 1, 1), reservationId: "test:planning", maxTokens: 2000,
    state: "settled", usage: { kind: "reported", totalTokens: 100 } } as const;
  const budgetId = "test:budget", authorizationRef = "test:authorized";
  const grant: CentralLearningGrant = { schemaVersion: 2, grantId, issueId, jobId: "managed", scope: centralScope, domain: "tool",
    budgetId, authorizationRef, planRef: "test:plan", status: "open", focusRevision: 2, steps: 1, reservations: [receipt],
    allowance: { schemaVersion: 2, unit: "total_model_tokens", maxTokens: 2000, maxCalls: 1, maxSteps: 1, maxPromptChars } };
  const managed: LearningJob = { jobId: grant.jobId, domain: "tool", scope: centralScope, observationId: "report", state: "queued",
    attempt: 1, maxAttempts: 64, breakerOpen: false, dedupeKey: "managed", coordination: { issueId, grantId } };
  const initial = archive({ ...emptyBoardState(), sequence: 10, jobs: [{ ...job, attempt: 0, state: "queued" }, { ...managed, attempt: 0 }],
    centralLearningGrants: [{ ...grant, steps: 0, reservations: [] }],
    learningIssues: [issue], centralLearningBudgets: [{ schemaVersion: 1, budgetId, authorizationRef, scope: centralScope,
      unit: "total_model_tokens", limits: reserve, mode: "exclusive_new_funding", openedAt: at, openedSequence: 1 }] }, planVersionId(jobId), plan);
  const source = selectToolFocusedSource(initial, issue, scope, centralScope);
  assert.ok(source.ok);
  const stage = toolCentralStageIdentity(initial, source, options.mode, options.modelRef, context);
  assert.ok(stage.ok);
  const input: ManagedToolStage = { issueId, grantId, expectedIssueRevision: issue.revision,
    ...(context === undefined ? {} : { sourceContext: context }),
    stageRef: stage.stageRef, policyRef: stage.policyRef, sourceBindingRef: stage.sourceBindingRef,
    offer: { offerId: "test:offer", owner: { plane: "agent", domain: "tool" }, policyRef: stage.policyRef, reserve, maxPromptChars } };

  const decision = { action: "defer", reason: "more_evidence", neededEvidence: ["Original ID format", "Handling duplicates"],
    rationale: "No examples", existingInsufficiency: "Missing contract", expectedBenefit: "Avoid assumptions",
    constructionCost: "No construction", alternatives: ["Read contract"] } as const;
  const original = { jobId, attempt: 1, step: 1, decision };
  const decisionVersionId = toolLearningDecisionVersionId(original);
  const withDecision = archive({ ...initial, jobs: [job, managed], centralLearningGrants: [grant] }, decisionVersionId,
    { type: "tool_learning_decision", schemaVersion: 1, grantId, ...original });
  const result = { type: "tool_learning_result", schemaVersion: 1, jobId, attempt: 1, outcome: "waiting_evidence",
    inputFingerprint: toolLearningInputFingerprint(withDecision, plan), inputFingerprintPolicy: 2,
    code: decision.reason, decision, decisionVersionId, occurredAt: at, search: { status: "complete", candidates: [], failures: [] } };
  const state = archive(withDecision, resultVersionId(jobId, 1), result);
  return { state, input, result, grant, issue, job, receipt, decision, managed, plan };
}

function page(text: string, id: string, origin: "user_statement" | "model_proposal" = "user_statement") {
  return centralMaterialFromPage({ ref: id, originalRef: id, originalScope: options.centralScope, owner: "session", origin,
    coordinate: { runId: "run", sequence: 1 }, start: 0, end: text.length, totalChars: text.length, sourceHash: contentHashOf(text), text });
}

function packet(materials: readonly CentralRuntimeMaterial[], purpose = "Normalize IDs", intentId = "intent:ids") {
  const text = canonicalJson({ type: "central_runtime_learning_signal", schemaVersion: 1, intent: { intentId },
    operation: { kind: "dispatch", purpose, operationId: "test:dispatch", expectedChange: "Resolve an input ambiguity",
      allowance: { schemaVersion: 2, unit: "total_model_tokens", maxTokens: 2000, maxCalls: 1, maxSteps: 1, maxPromptChars: 12000 },
      sourceRefs: [...new Set(materials.map(row => row.ref))] },
    interpretation: "public_learning_purpose_and_residual_not_permission_or_quality_verdict", materials, original: null });
  return { ref: `central-runtime-context:${contentHashOf(text)}`, text };
}

function waitingFixture() {
  const first = page("IDs can repeat", "source:first");
  const fresh = page("Keep leading zeroes, including 0007", "source:second");
  const claim = page("The examples should already suffice", "source:claim", "model_proposal");
  const previous = packet([first]);
  const { state, input, job, grant, plan } = fixture(previous);
  const initial = emptyCentralRuntimeState(options.centralScope);
  const record = buildCentralRuntimeRecord({ state: { ...initial, materials: [first, fresh, claim] },
    previousRef: initialCentralRuntimeRef(options.centralScope), reason: "test_sources", sourceRefs: [] });
  const board = { ...state, rewardV2Facts: [{ ...record, sequence: state.sequence }] };
  const ready = (context: typeof previous, current: BoardState = board) =>
    waitingToolJobReady(current, job, plan, "after_turn", false, false, { previous: input, context });
  return { board, ready, grant, previous, first, fresh, claim, input, job, plan };
}

test("reconciliation, more money and a rewritten question cannot wake a completed evidence request", () => {
  const { board, ready, grant, previous, first } = waitingFixture();
  assert.equal(ready(previous), false);
  for (const maxTokens of [100, 4000]) {
    const allowance = { ...grant.allowance, maxTokens };
    assert.equal(ready(packet([first], "Try once more"), { ...board, centralLearningGrants: [{ ...grant, allowance }] }), false);
  }
});

test("one new original supplied to the same purpose can resume a deferred tool without changing its funds", () => {
  const { board, ready, first, fresh, claim } = waitingFixture();
  assert.equal(ready(packet([first, fresh])), true);
  assert.equal(ready(packet([fresh])), true);
  assert.equal(ready(packet([first, first])), false);
  assert.equal(ready(packet([first, claim])), false);
  assert.equal(ready(packet([fresh], "Different task", "another-intent")), false);
  assert.equal(ready(packet([page("unrecorded", "source:other")])), false);
  assert.equal(ready({ ...packet([fresh]), ref: "forged" }), false);
  assert.equal(ready(packet([fresh]), { ...board, tombstones: [{ entityId: "source:second", entityType: "asset",
    boardSequence: board.sequence, reason: "withdrawn" }] }), false);
});

test("a new original does not revive a closed, unresolved or unrelated assignment", () => {
  const { board, ready, grant, fresh, input, job, plan } = waitingFixture();
  const context = packet([fresh]);
  assert.equal(ready(context, { ...board, centralLearningGrants: [{ ...grant, status: "closed" }] }), false);
  const unknown = grant.reservations.map(r => ({ ...r, usage: { kind: "unknown" as const, reason: "missing receipt" } }));
  assert.equal(ready(context, { ...board, centralLearningGrants: [{ ...grant, reservations: unknown }] }), false);
  const unrelated = { ...input, grantId: "elsewhere" };
  assert.equal(waitingToolJobReady(board, job, plan, "after_turn", false, false, { previous: unrelated, context }), false);
  assert.equal(ready(packet([fresh], "Same question", "intent:unrelated")), false);
});

test("only the current, settled Tool defer returns its own evidence request", () => {
  const { state, input, result, grant, issue, job, receipt, decision, managed } = fixture();
  const read = (patch: Partial<BoardState> = {}, stage: ManagedToolStage = input) =>
    readToolStageEvidenceRequest({ ...state, ...patch }, options, stage);

  assert.deepEqual(read(), { resultRef: resultVersionId(job.jobId, job.attempt), neededEvidence: decision.neededEvidence });
  assert.equal(read({}, { ...input, sourceBindingRef: "other-source" }), undefined);
  assert.equal(read({}, { ...input, grantId: "other-grant" }), undefined);
  assert.equal(read({}, { ...input, offer: { ...input.offer, owner: { plane: "user" } } }), undefined);
  assert.equal(read({}, { ...input, expectedIssueRevision: input.expectedIssueRevision - 1 }), undefined);
  assert.equal(readToolStageEvidenceRequest(state, { ...options, mode: "after_turn" }, input), undefined);
  assert.equal(readToolStageEvidenceRequest(state, { ...options, scope: "other-workspace" }, input), undefined);

  assert.equal(read({ learningIssues: [{ ...issue, decision: { kind: "unreviewed" } }] }), undefined);
  assert.equal(read({ jobs: [{ ...job, state: "cancelled" }, managed] }), undefined);
  assert.equal(read({ jobs: [{ ...job, attempt: job.attempt + 1 }, managed] }), undefined);
  assert.equal(read({ jobs: [job, { ...managed, state: "cancelled" }] }), undefined);
  assert.equal(read({ centralLearningGrants: [{ ...grant, status: "closed" }] }), undefined);
  assert.equal(read({ centralLearningGrants: [{ ...grant, authorizationRef: "other-authorization" }] }), undefined);
  assert.equal(read({ centralLearningGrants: [{ ...grant, reservations: [{ ...receipt, usage: { kind: "unknown", reason: "no billing tail" } }] }] }), undefined);
  assert.equal(read({ centralLearningGrants: [{ ...grant, claim: { claimId: "new-claim", step: 2, ownerId: "worker", expiresAt: at } }] }), undefined);

  const removed = { entityId: result.decisionVersionId, entityType: "asset" as const, boardSequence: 10, reason: "withdrawn" };
  assert.equal(read({ tombstones: [removed] }), undefined);
  const replaced = { ...result, decision: { ...decision, neededEvidence: ["Unverified new request"] } };
  const cleaned = { ...result, previousCode: result.code, code: "allowance_release_failed", cleanupCode: "cleanup_unconfirmed" };
  for (const content of [replaced, cleaned]) {
    const assets = state.assets.map(asset => asset.versionId === resultVersionId(job.jobId, job.attempt)
      ? { ...asset, content, contentHash: contentHashOf(content) } : asset);
    assert.equal(read({ assets }), undefined);
  }
});
