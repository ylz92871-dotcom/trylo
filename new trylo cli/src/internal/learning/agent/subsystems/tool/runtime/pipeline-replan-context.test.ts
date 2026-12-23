import assert from "node:assert/strict";
import test from "node:test";
import { projectToolEvidenceRequest } from "../../../../../integration/central-learning/runtime-tool-evidence.js";
import { contentHashOf } from "../../../../control/hash.js";
import { emptyBoardState, type BoardState } from "../../../../control/state.js";
import type { LearningJob } from "../../../../control/contracts.js";
import { planToolLearning } from "../adapters/evolution/planning-model.js";
import { toolLearningDecisionVersionId } from "../domain/evolution/decision-identity.js";
import { packToolLearningContext } from "../domain/evolution/learning-context-budget.js";
import { TOOL_PLANNING_INSTRUCTION, toolLearningPlanningPrompt, type ToolLearningContext } from "../domain/evolution/learning-plan.js";
import { planVersionId, resultVersionId, toolLearningJobId, type ToolLearningPlan } from "../domain/evolution/pipeline.js";
import { toolPlanningResearch } from "./pipeline-research.js";

const at = "2026-12-12T00:00:00.000Z", scope = "project:orders";
const plan: ToolLearningPlan = { type: "tool_learning_plan", schemaVersion: 1, scope, capability: "Normalize order IDs",
  createdAt: at, trigger: { runId: "order-run", proposalKey: "order-gap", action: "user_requested", evidenceRefs: ["order-task"] } };
const jobId = toolLearningJobId(plan), grantId = "order-grant", firstRef = resultVersionId(jobId, 1);
const questions = ["原始订单号中的前导零是否保留？", "给出一组重复订单的预期结果"];
const search = { status: "complete", candidates: [], failures: [] } as const;
const allowance = { grantId, maxCalls: 4, callsRemaining: 2, maxTokens: 30000, tokensRemaining: 15000, maxPromptChars: 48000 };

function archived(state: BoardState, versionId: string, content: unknown): BoardState {
  const proposalId = "proposal:" + versionId;
  return { ...state,
    assets: [...state.assets, { versionId, content, contentHash: contentHashOf(content), scope, kind: "workflow", source: "inferred",
      schemaVersion: 1, createdAt: at, createdFromProposalId: proposalId }],
    proposals: [...state.proposals, { proposalId, domain: "tool", scope, assetKind: "workflow", candidateRef: versionId,
      hypothesis: "Normalize identifiers", observationRefs: [], risk: "low", requiredVerifiers: [], requestedAuthorities: [],
      source: "inferred", lifecycle: "evaluating" }] };
}

function fixture(neededEvidence: readonly string[] = questions) {
  const job: LearningJob = { jobId, domain: "tool", scope, observationId: "order-task", dedupeKey: "order-gap",
    state: "waiting_evidence", attempt: 1, maxAttempts: 3, breakerOpen: false };
  const decision = { action: "defer", reason: "more_evidence", neededEvidence, rationale: "Missing independent examples",
    existingInsufficiency: "No order contract", expectedBenefit: "Fewer mistakes", constructionCost: "Unclear", alternatives: ["Check examples"] } as const;
  const original = { jobId, attempt: 1, step: 2, decision };
  const decisionVersionId = toolLearningDecisionVersionId(original);
  const initial = archived({ ...emptyBoardState(), jobs: [job] }, planVersionId(jobId), plan);
  const withDecision = archived(initial, decisionVersionId, { type: "tool_learning_decision", schemaVersion: 1, grantId, ...original });
  const result = { type: "tool_learning_result", schemaVersion: 1, jobId, attempt: 1, outcome: "waiting_evidence",
    code: decision.reason, decision, decisionVersionId, occurredAt: at, search };
  return { state: archived(withDecision, firstRef, result), job, decisionVersionId, result };
}

const projectEvidenceRequest = (request: { readonly resultRef: string; readonly neededEvidence: readonly string[] }) =>
  projectToolEvidenceRequest(request, scope, ["opaque-secret-for-test"]);

function prepare(state: BoardState, stage = { attempt: 2, grantId, projectEvidenceRequest }): ToolLearningContext {
  const research = toolPlanningResearch(state, plan, jobId, stage);
  assert.ok(research.ok);
  const { ok: _ok, ...facts } = research;
  return { plan, allowance, search, availableTools: [], priorVersions: [], groundedSamples: [],
    requirements: [{ kind: "user_requirement", ref: "order-task", text: "保留订单号中的前导零" }], ...facts };
}

function pack(input: ToolLearningContext) {
  const packed = packToolLearningContext(input);
  assert.ok(packed.ok);
  return packed.context;
}

async function delivered(input: ToolLearningContext) {
  let prompt = "";
  await planToolLearning({
    async submit(task) {
      assert.equal(task.name, "tool-learning-plan");
      assert.ok(typeof task.input.prompt === "string");
      prompt = task.input.prompt;
      return { taskId: task.taskId };
    },
    async wait(taskId) { return { observed: "terminal", status: "completed", taskId, output: "{}" }; },
    async cancel() { return true; }, async status() { return "completed"; }, onProgress() { return () => {}; },
  }, pack(input), { taskId: "planning:second", signal: new AbortController().signal });
  return JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1));
}

test("Tool quote and second planner request recover the same original questions without promoting them to evidence", async () => {
  const { state, job, decisionVersionId } = fixture();
  const quote = prepare(state);
  const running = prepare({ ...state, jobs: [{ ...job, state: "running", attempt: 2 }] });
  const view = await delivered(running);

  assert.deepEqual(view.previousEvidenceRequest?.neededEvidence, questions);
  assert.deepEqual(view.previousEvidenceRequest, pack(quote).previousEvidenceRequest);
  assert.equal(view.previousEvidenceRequest.decisionVersionId, decisionVersionId);
  assert.equal(view.previousEvidenceRequest.attempt, 1);
  assert.equal(view.previousEvidenceRequest.resultRef, firstRef);
  assert.equal(view.previousEvidenceRequest.disclosure, "complete");
  assert.deepEqual(view.requirements, quote.requirements);
  assert.deepEqual(view.groundedSamples, []);
  assert.deepEqual(view.allowance, allowance);
});

test("old, foreign, withdrawn and substituted returns cannot revive the planner questions", () => {
  const { state, job, result, decisionVersionId } = fixture();
  assert.equal(prepare(state).previousEvidenceRequest?.count, 2);
  assert.equal(prepare(state, { attempt: 2, grantId: "other", projectEvidenceRequest }).previousEvidenceRequest, undefined);
  assert.equal(prepare(state, { attempt: 3, grantId, projectEvidenceRequest }).previousEvidenceRequest, undefined);

  for (const entityId of [firstRef, decisionVersionId, planVersionId(jobId)]) {
    assert.equal(prepare({ ...state, tombstones: [{ entityId, entityType: "asset", boardSequence: 10, reason: "withdrawn" }] })
      .previousEvidenceRequest, undefined);
  }
  for (const content of [{ ...result, decision: { ...result.decision, neededEvidence: ["replacement"] } },
    { ...result, code: "allowance_release_failed", previousCode: result.code }]) {
    const assets = state.assets.map(row => row.versionId === firstRef ? { ...row, content, contentHash: contentHashOf(content) } : row);
    assert.equal(prepare({ ...state, assets }).previousEvidenceRequest, undefined);
  }
  for (const invalid of [{ ...job, scope: "foreign" }, { ...job, state: "cancelled" as const }, { ...job, attempt: 2 }]) {
    assert.equal(prepare({ ...state, jobs: [invalid] }).previousEvidenceRequest, undefined);
  }
});

test("the planner receives the host projection only, and an oversized list keeps an explicit source locator", async () => {
  const privateState = fixture(["opaque-secret-for-test", "one ordinary question"]).state;
  const view = await delivered(prepare(privateState));
  assert.equal(view.previousEvidenceRequest?.disclosure, "redacted");
  assert.equal(JSON.stringify(view).includes("opaque-secret-for-test"), false);
  assert.equal(view.previousEvidenceRequest.neededEvidence[1], "one ordinary question");

  const original = prepare(fixture(Array(16).fill("样".repeat(1800))).state);
  const limited = { ...original, allowance: { ...allowance, maxPromptChars: 17000 } };
  const bounded = pack(limited);
  const request = (await delivered(limited)).previousEvidenceRequest;
  assert.equal(request.disclosure, "omitted_capacity");
  assert.equal(request.count, 16);
  assert.equal(request.resultRef, firstRef);
  assert.equal(request.neededEvidence, undefined);
  assert.ok(TOOL_PLANNING_INSTRUCTION.length + toolLearningPlanningPrompt(bounded).length <= limited.allowance.maxPromptChars);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= limited.allowance.maxPromptChars);
  assert.deepEqual(bounded.allowance, limited.allowance);
});
