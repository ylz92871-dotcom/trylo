import assert from "node:assert/strict";
import test from "node:test";
import { record } from "../domain/trace-parse.js";
import { buildWorkflowImprovement, workflowImprovementReputation } from "../improvement/index.js";
import { improvementFeedbackFixture, searchImprovementFixture } from "../testing/improvement-fixtures.js";
import { resultRecord, runtimeFixture, withImprovementBoard } from "../testing/improvement-runtime-fixtures.js";
import { createWorkflowImprovementRuntime } from "./improvement-runtime.js";
import { workflowCorrectionAllows } from "./improvement-lineage.js";
import { workflowImprovementHistory } from "./improvement-selection.js";

const fixture = searchImprovementFixture(), task = fixture.opportunity.task;
const action = "Verify that the generated source was rebuilt before locating its owner.";
const observed = "receipt:generated-file";

function assessableRuntime(boardRoot: string) {
  return runtimeFixture(boardRoot, {
    newModel: () => ({
      async propose(input) {
        if (input.parent === undefined) return { ok: true, value: fixture.proposal };
        const procedure = fixture.proposal.procedure;
        return { ok: true, value: { ...fixture.proposal,
          diagnosis: { ...fixture.proposal.diagnosis, supportingRefs: [observed] },
          procedure: { ...procedure, steps: procedure.steps.map((step, index) => index === 0 ? { ...step, action } : step) },
          changes: [{ ...fixture.proposal.changes[0]!, kind: "replace", stepIds: ["confirm-owner"],
            before: procedure.steps[0]!.action, after: action, evidenceRefs: [observed] }] } };
      },
      usage: () => ({ calls: 1, tokens: 100, observedTokens: 100, uncertain: false }),
    }),
    async assessQuality({ receipts }) {
      const { executionId, ref, outcome } = receipts.at(-1)!;
      return { ok: true, value: { quality: outcome === "succeeded" ? "passed" : "failed",
        processEvidence: { kind: "complete", checkerRef: "host:source-ownership",
          checkedStepIds: ["confirm-owner", "scoped-search"], skippedStepIds: [], evidenceRefs: [ref] },
        comparison: { comparisonKey: "source-check:matched", unit: "tool_calls",
          baselineExecutionId: `baseline:${executionId}`, candidateExecutionId: executionId,
          baselineQuality: "passed", baselineCost: 4, candidateCost: 2, evidenceRefs: [`baseline:${ref}`, ref] } } };
    },
  });
}

type Fixture = ReturnType<typeof assessableRuntime>;

async function adopt(fx: Fixture, label: string, versionId?: string) {
  const result = resultRecord(await fx.runtime.context(label, { task, boundary: label,
    ...(versionId === undefined ? {} : { versionId }) }));
  assert.ok(record(result.use));
  return { useId: String(result.use.useId), versionId: String(result.use.versionId) };
}

async function checkUse(fx: Fixture, useId: string, label: string, outcome: "succeeded" | "failed" = "succeeded") {
  const sequence = fx.state.snapshot.watermark + 1, executionId = `session:contract/${label}`, ref = `receipt:${label}`;
  fx.state.snapshot = { ...fx.state.snapshot, executionId, watermark: sequence, receipts: [
    { ref, sequence, executionId, toolCallId: label, tool: "search_text", outcome },
  ] };
  const result = resultRecord(await fx.runtime.feedback(`feedback:${label}`, { useId,
    exposure: "reported_used", evidenceRefs: [ref], followedStepIds: [], explanation: "The host observed this invocation." }));
  assert.ok(record(result.reputation));
  return result.reputation.standing;
}

async function publishChild(fx: Fixture) {
  const executionId = "session:contract/generator", sequence = fx.state.snapshot.watermark + 1;

  fx.state.snapshot = { watermark: sequence, executionId,
    evidence: [{ ref: observed, executionId, kind: "tool_failure", summary: "The generated source was not rebuilt." }],
    receipts: [{ ref: observed, sequence, executionId, toolCallId: "inspect", tool: "read_file", outcome: "failed" }] };
  resultRecord(await fx.runtime.opportunity("revise", { ...fixture.opportunity, trigger: "observed_execution", evidenceRefs: [observed] }));
  await fx.runtime.settlePending();

  const view = await fx.ports.store.read();
  assert.ok(view.ok);
  assert.equal(view.value.versions.length, 2);
  assert.equal(view.value.versions[1]!.artifact.parentVersionId, view.value.versions[0]!.versionId);
  return view.value.versions[1]!.versionId;
}

test("automatic reuse protects a supported parent through one successful trial then switches on independent support", async () =>
  withImprovementBoard(async root => {
    const fx = assessableRuntime(root);
    try {
      resultRecord(await fx.runtime.opportunity("learn", fixture.opportunity));
      await fx.runtime.settlePending();
      const parent = await adopt(fx, "parent-a");

      await checkUse(fx, parent.useId, "parent-a");
      assert.equal(await checkUse(fx, (await adopt(fx, "parent-b")).useId, "parent-b"), "supported");
      const child = await publishChild(fx);

      assert.equal((await adopt(fx, "automatic-untried")).versionId, parent.versionId);
      assert.equal(await checkUse(fx, (await adopt(fx, "trial-a", child)).useId, "trial-a"), "trial");
      assert.equal((await adopt(fx, "automatic-once")).versionId, parent.versionId);
      assert.equal(await checkUse(fx, (await adopt(fx, "trial-b", child)).useId, "trial-b"), "supported");
      const promoted = await adopt(fx, "automatic-twice");

      assert.equal(promoted.versionId, child);
      assert.equal(await checkUse(fx, promoted.useId, "later-failure", "failed"), "needs_revision");
      assert.equal((await adopt(fx, "after-failure")).versionId, parent.versionId);
      const explicit = resultRecord(await fx.runtime.context("force-harm", { task, boundary: "next", versionId: child }));
      assert.equal(explicit.status, "not_applicable");
    } finally { await fx.runtime.close(); }
  }));

test("writer rechecks automatic selection when a parent's first matched benefit arrives during handoff", async () =>
  withImprovementBoard(async root => {
    const fx = assessableRuntime(root);
    try {
      resultRecord(await fx.runtime.opportunity("learn", fixture.opportunity));
      await fx.runtime.settlePending();
      const pending = await adopt(fx, "parent-b");
      await publishChild(fx);

      const racing = createWorkflowImprovementRuntime({ ...fx.options, ...fx.ports, store: { ...fx.ports.store,
        async adopt(...args) {
          assert.equal(await checkUse(fx, pending.useId, "parent-b"), "trial");
          return fx.ports.store.adopt(...args);
        } } });
      try {
        const stale = await racing.context("automatic", { task, boundary: "before search" });
        assert.equal(stale.ok, false);
        if (!stale.ok) assert.equal(stale.code, "workflow_improvement_handoff_stale");
        assert.equal((await adopt(fx, "retry")).versionId, pending.versionId);
      } finally { await racing.close(); }
    } finally { await fx.runtime.close(); }
  }));

test("a matching opportunity ID cannot stand in for the actual pending user correction", () => {
  const draft = fixture.opportunity;
  const correction = { ...draft, trigger: "user_correction" as const, evidenceRefs: ["user:changed"] };
  const pending = [{ record: { opportunity: correction } }];

  assert.equal(workflowCorrectionAllows([], pending, draft), false);
  assert.equal(workflowCorrectionAllows([], pending, correction), true);
});

test("a still applicable failure survives extra facts without carrying positive evidence to a different case", () => {
  const built = buildWorkflowImprovement(fixture);
  assert.ok(built.ok);
  const versionId = "version:case", known = { ...task, conditions: { ...task.conditions, generated: "yes" } };
  const adverse = improvementFeedbackFixture({ versionId, task: known, quality: "failed" });
  const additional = { ...known, conditions: { ...known.conditions, size: "large" } };

  assert.equal(workflowImprovementReputation(built.value, [adverse], versionId, additional).standing, "needs_revision");
  assert.equal(workflowImprovementReputation(built.value, [{ ...adverse, quality: "passed" }], versionId, additional).qualityPasses, 0);
  const changed = { ...known, conditions: { ...known.conditions, generated: "no" } };
  assert.equal(workflowImprovementReputation(built.value, [adverse], versionId, changed).standing, "untried");

  const recent = Array.from({ length: 16 }, (_, i) => improvementFeedbackFixture({ versionId, feedbackId: `f:${i}`,
    executionId: `e:${i}`, useId: `u:${i}`, quality: "unknown" }));
  const history = workflowImprovementHistory({ versions: [{ versionId, artifact: built.value, status: "eligible" }],
    uses: [], recentIssues: [], opportunities: [], feedback: [adverse, ...recent] }, fixture.opportunity);
  assert.equal(history.feedback[0]?.feedbackId, adverse.feedbackId);
  assert.equal(history.feedback.at(-1)?.feedbackId, recent.at(-1)?.feedbackId);
});
