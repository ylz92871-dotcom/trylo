import assert from "node:assert/strict";
import test from "node:test";
import type { CentralDeliberationRequest, CentralLearningIntentDraft } from "../../learning/central/runtime/contracts.js";
import { emptyCentralRuntimeState } from "../../learning/central/runtime/records.js";
import { completeOperation } from "../../learning/central/runtime/transitions.js";
import { CENTRAL_RUNTIME_LIMITS } from "../../learning/central/runtime/validation.js";
import { createCentralLearningChangeView } from "./change-prompt.js";
import { packCentralDeliberationContext } from "./deliberation-context.js";
import { projectToolEvidenceRequest, toolEvidenceResult, wrapAgentDispatch } from "./runtime-tool-evidence.js";

const resultRef = "tool-result:original-1";
const scope = "D:\\projects\\demo";
const refs = ["work:original", "grant:original"];
const dispatch = { ok: true, workAttempted: true, status: "waiting_dependency" } as const;

function result(neededEvidence: readonly string[], secrets: readonly string[] = []) {
  const request = projectToolEvidenceRequest({ resultRef, neededEvidence }, scope, secrets);
  return toolEvidenceResult(request, refs);
}

test("a deferred Tool planner returns its ordered questions and original result without granting credit or a retry", () => {
  const neededEvidence = ["96 行原始数据", "边界条件", "一条输入与预期输出", "再次使用的场景"];
  const recovered = result(neededEvidence);
  const receipt = JSON.parse(recovered.publicResult);
  assert.equal(recovered.outcome, "unknown");
  assert.equal(recovered.wait, undefined);
  assert.deepEqual(recovered.resultRefs, [...refs, resultRef]);
  assert.equal(receipt.reason, "tool_more_evidence_required");
  assert.equal(receipt.goalCompletion, "unknown");
  assert.equal(receipt.economicGain, "unknown");
  assert.equal(receipt.toolEvidenceRequest.resultRef, resultRef);
  assert.equal(receipt.toolEvidenceRequest.disclosure, "complete");
  assert.deepEqual(receipt.toolEvidenceRequest.neededEvidence, neededEvidence);

  const first = wrapAgentDispatch(recovered, dispatch);
  assert.deepEqual(JSON.parse(first.publicResult).originalStageResult, receipt);
  assert.deepEqual(JSON.parse(first.publicResult).originalDispatch, dispatch);
  assert.equal(first.outcome, recovered.outcome);
});

test("the public request uses the host redactor, keeps the native source untouched and never copies other fields", () => {
  const secret = "opaque-credential-fixture";
  const source = { resultRef, neededEvidence: ["真实样例 " + secret, "another example"], rawInput: "private payload" };
  const request = projectToolEvidenceRequest(source, scope, [secret]);
  const receipt = toolEvidenceResult(request, refs);
  assert.equal(request.disclosure, "redacted");
  assert.equal(receipt.publicResult.includes(secret), false);
  assert.equal(receipt.publicResult.includes(source.rawInput), false);
  assert.equal(source.neededEvidence[0], "真实样例 " + secret);
  assert.equal(JSON.parse(receipt.publicResult).toolEvidenceRequest.neededEvidence[1], "another example");
});

test("invalid text and oversized escaped requests retain an explicit count and ref without a partial list", () => {
  for (const [text, disclosure] of [["bad\ud800", "omitted_unsafe"], ['"'.repeat(2048), "omitted_capacity"]] as const) {
    const recovered = result(Array(16).fill(text));
    const request = JSON.parse(recovered.publicResult).toolEvidenceRequest;
    assert.equal(request.disclosure, disclosure);
    assert.equal(request.count, 16);
    assert.equal(request.neededEvidence, undefined);
    assert.equal(request.resultRef, resultRef);
    assert.ok(recovered.publicResult.length <= CENTRAL_RUNTIME_LIMITS.textChars);
  }
});

test("an otherwise fitting request accounts for the first dispatch envelope and preserves its exact receipt", () => {
  const recovered = result(Array(16).fill("a".repeat(2016)));
  assert.equal(JSON.parse(recovered.publicResult).toolEvidenceRequest.disclosure, "complete");
  const originalDispatch = { ...dispatch, jobId: "x".repeat(160) };
  const first = wrapAgentDispatch(recovered, originalDispatch);
  assert.ok(first.publicResult.length <= CENTRAL_RUNTIME_LIMITS.textChars);
  const body = JSON.parse(first.publicResult);
  assert.deepEqual(body.originalDispatch, originalDispatch);
  assert.equal(body.originalStageResult.toolEvidenceRequest.disclosure, "omitted_capacity");
  assert.equal(body.originalStageResult.toolEvidenceRequest.count, 16);
  assert.equal(body.originalStageResult.toolEvidenceRequest.neededEvidence, undefined);
});

test("the next central thought receives the planner questions through completion, packing and provider serialization", () => {
  const workspace = "workspace:tool-evidence";
  const budgetId = "budget:original";
  const allowance = { schemaVersion: 2, unit: "total_model_tokens", maxTokens: 100000, maxCalls: 4, maxSteps: 4, maxPromptChars: 80000 } as const;
  const operation = { kind: "dispatch", operationId: "operation:tool", purpose: "Identify recurring input gaps",
    expectedChange: "Determine whether the available rows suffice", sourceRefs: ["report:original"], allowance } as const;
  const intent: CentralLearningIntentDraft = { intentId: "intent:tool", subject: { plane: "agent", domain: "tool", issueId: "issue:original" },
    goal: "Reduce repeated data preparation", rationale: "The same input was normalized repeatedly",
    conditions: ["Same input contract"], knowledge: [], residual: ["Do the examples cover missing values?"],
    commitment: { purpose: operation.purpose, assumptions: [], reconsiderWhen: ["The input contract changes"] },
    revisionReason: "Inspect available examples", sourceRefs: operation.sourceRefs, continuation: { kind: "ready", operation } };
  const questions = ["提供缺失值样例", "给出对应的期望输出"];
  const recovered = result(questions);

  for (const receipt of [recovered, wrapAgentDispatch(recovered, dispatch)]) {
    const state = completeOperation({ ...emptyCentralRuntimeState(workspace), intents: [intent] },
      { intentId: intent.intentId, operation, result: receipt });
    const continuation = state.intents[0]!.continuation;
    assert.ok(continuation.kind === "ready" && continuation.operation.kind === "think");
    const request: CentralDeliberationRequest = { schemaVersion: 1, scope: workspace, budgetId, boardSequence: 1,
      configuration: { schemaVersion: 1, configurationRef: "config:original", authorizationRef: "auth:original", allowance },
      resources: { boardSequence: 1, budgetId, limits: { tokens: 100000, calls: 4, steps: 4 }, occupied: { tokens: 0, calls: 0, steps: 0 },
        available: { tokens: 100000, calls: 4, steps: 4 }, status: "available", holdReason: null },
      stateRef: "state:returned", state, opportunities: [], organization: [], materials: [], operation: continuation.operation };

    // Even when no duplicate work-result material fits, the active purpose keeps its receipt.
    const packed = packCentralDeliberationContext(request, candidate => candidate.materials.length === 0);
    const message = createCentralLearningChangeView(packed).messages.find(row => row.role === "user");
    assert.ok(typeof message?.content === "string");
    const completed = JSON.parse(message.content).completed;
    assert.equal(completed.length, 1);
    assert.equal(completed[0].outcome, "unknown");
    const body = JSON.parse(completed[0].publicResult);
    assert.deepEqual((body.originalStageResult ?? body).toolEvidenceRequest.neededEvidence, questions);
  }
});
