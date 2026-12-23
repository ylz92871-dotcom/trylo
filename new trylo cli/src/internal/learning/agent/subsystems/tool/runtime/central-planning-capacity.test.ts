import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createBoardReader, withBoardWriter } from "../../../../../adapters/learning-store/file-event-store.js";
import { testScratchPath } from "../../../../../testing/scratch.js";
import type { CentralStagePreparation } from "../../../../../integration/central-learning/contracts.js";
import { boundToolLearningContext } from "../domain/evolution/learning-context-budget.js";
import { TOOL_PLANNING_INSTRUCTION, toolLearningPlanningPrompt } from "../domain/evolution/learning-plan.js";
import { createToolCentralLearning } from "./central-learning.js";
import { prepareToolPlanningContext } from "./pipeline-planning-context.js";
import { enqueueToolLearningPlan } from "./pipeline-queue.js";

const at = "2026-12-12T01:30:00.000Z";
const scope = "workspace:tool-quote", centralScope = "workspace:central-quote";
const authorization = { schemaVersion: 2 as const, unit: "total_model_tokens" as const,
  maxTokens: 60000, maxCalls: 4, maxSteps: 4, maxPromptChars: 90000 };
const plan = {
  type: "tool_learning_plan", schemaVersion: 1, scope, capability: "TEST ONLY count complete records", createdAt: at,
  trigger: { runId: "task:count", action: "user_requested", proposalKey: "count", evidenceRefs: ["task:source"] },
} as const;

test("planning capacity counts the mandatory input and recomputes when the limit gains digits", async t => {
  const boardRoot = await mkdtemp(testScratchPath("tool-planning-"));
  t.after(async () => {
    assert.equal(path.dirname(boardRoot), testScratchPath());
    await rm(boardRoot, { recursive: true, force: true });
  });
  const allowance = { grantId: "grant:test", maxTokens: 60000, maxCalls: 4, tokensRemaining: 60000, callsRemaining: 4, maxPromptChars: 9 };
  const source = { ref: "content:private", text: "task \"record\"\n".repeat(1200) };
  const prepare = (maxPromptChars: number) => prepareToolPlanningContext({
    boardRoot, plan, jobId: "job:count", attempt: 1, search: { status: "complete", candidates: [], failures: [] },
    signal: new AbortController().signal, services: { centralSourceContext: source },
  }, { ...allowance, maxPromptChars });
  const refused = await prepare(allowance.maxPromptChars);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "planning_context_exceeds_allowance");
  assert.ok("capacity" in refused);
  const { promptChars, contextBytes, maxPromptChars, sufficientMaxPromptChars } = refused.capacity;
  assert.equal(maxPromptChars, allowance.maxPromptChars);
  assert.ok(sufficientMaxPromptChars > Math.max(promptChars, contextBytes));
  const fitted = await prepare(sufficientMaxPromptChars);
  assert.ok(fitted.ok);
  assert.deepEqual(fitted.context.centralSourceContext, source);
  // At this input size the planning reserve is saturated at either digit width.
  const original = { ...fitted.context, allowance };
  assert.equal(promptChars, TOOL_PLANNING_INSTRUCTION.length + toolLearningPlanningPrompt(original).length);
  assert.equal(contextBytes, Buffer.byteLength(JSON.stringify(original), "utf8"));
  assert.equal(boundToolLearningContext(original), undefined);
  assert.equal((await prepare(sufficientMaxPromptChars - 1)).ok, false);
  const optional = { toolId: "catalog:other", description: "optional".repeat(6000) };
  const bounded = boundToolLearningContext({ ...fitted.context, availableTools: [optional] });
  assert.deepEqual(bounded, fitted.context);
});

for (const [unit, text] of [["prompt", "Original contract. ".repeat(1000)], ["bytes", "完整保留原文".repeat(2200)]] as const) {
  test(`central tool preparation returns a usable, content-free quote for a ${unit} overflow`, async t => {
    const boardRoot = await mkdtemp(testScratchPath("tool-capacity-"));
    t.after(async () => {
      assert.equal(path.dirname(boardRoot), testScratchPath());
      await rm(boardRoot, { recursive: true, force: true });
    });
    const queued = await enqueueToolLearningPlan(boardRoot, plan);
    assert.ok(queued.ok);
    const signal = new AbortController().signal;
    const context = { ref: "content:private-context", text };
    let reads = 0;
    const owner = createToolCentralLearning({
      boardRoot, scope, centralScope, now: () => Date.parse(at), authorized: () => true,
      modelRef: "model:quote", mode: "after_turn", contextForIssue: async () => { reads++; return context; },
      run: async () => assert.fail("quoting cannot start work"),
    });
    const [issueId] = await owner.nominate(signal);
    assert.ok(issueId);
    const focused = await withBoardWriter(boardRoot, board => board.apply({
      type: "coordinate_learning", commandId: "quote:focus", issuedAt: at,
      action: { kind: "decide", issueId, expectedRevision: 1, decision: "focused_learning",
        reason: "TEST ONLY quote original input", sourceRefs: ["task:source"] },
    }));
    assert.ok(focused.ok);
    const quote = (maxPromptChars: number): Promise<CentralStagePreparation> => owner.prepare({
      issueId, authorizedAllowance: authorization, operationAllowance: { ...authorization, maxPromptChars },
    }, signal);

    const refused = await quote(24000);
    assert.equal(refused.status, "unavailable");
    assert.equal(refused.reason, "planning_context_exceeds_allowance");
    assert.deepEqual(refused.sourceRefs, [issueId]);
    assert.equal(reads, 1);
    assert.ok(refused.publicDetail, "capacity refusal must reach central deliberation with measured requirements");
    assert.doesNotMatch(refused.publicDetail, /private-context|Original contract|完整保留原文/u);
    const measured = /promptChars=(\d+), contextBytes=(\d+), maxPromptChars=24000, sufficientMaxPromptChars=(\d+)/u.exec(refused.publicDetail);
    assert.ok(measured, refused.publicDetail);
    const [chars, bytes, sufficient] = measured.slice(1).map(Number);
    assert.ok(chars && bytes && sufficient);
    assert.equal(unit === "prompt" ? chars : bytes, sufficient);
    assert.ok(unit === "prompt" ? bytes <= 24000 : chars <= 24000);
    const capped = await owner.prepare({ issueId, authorizedAllowance: { ...authorization, maxPromptChars: 24000 },
      operationAllowance: { ...authorization, maxPromptChars: sufficient } }, signal);
    assert.deepEqual(capped, refused);
    const exhausted = await owner.prepare({ issueId, authorizedAllowance: { ...authorization, maxTokens: 100 } }, signal);
    assert.deepEqual(exhausted, { status: "unavailable", reason: "tool_authorized_stage_envelope_exhausted", sourceRefs: [issueId] });
    assert.equal((await quote(sufficient - 1)).status, "unavailable");
    const fitted = await quote(sufficient);
    assert.equal(fitted.status, "ready");
    assert.equal(fitted.offer.maxPromptChars, sufficient);
    assert.deepEqual(fitted.sourceContext, context);

    const after = await createBoardReader(boardRoot).load();
    assert.ok(after.ok);
    assert.equal(after.state.sequence, focused.state.sequence);
    assert.equal(after.state.centralLearningGrants?.length ?? 0, 0);
  });
}
