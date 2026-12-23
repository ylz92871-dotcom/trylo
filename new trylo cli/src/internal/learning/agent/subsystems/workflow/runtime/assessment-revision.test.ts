import assert from "node:assert/strict";
import test from "node:test";
import { buildWorkflowImprovement, workflowImprovementReputation } from "../improvement/index.js";
import type { WorkflowImprovementFeedback } from "../improvement/contracts.js";
import { improvementFeedbackFixture, measuredSearchComparison, searchImprovementFixture } from "../testing/improvement-fixtures.js";
import { projectWorkflowImprovementFeedback, workflowFeedbackWindow } from "./improvement-feedback-evidence.js";
import { createWorkflowImprovementRuntime } from "./improvement-runtime.js";
import { runtimeFixture, withImprovementBoard } from "../testing/improvement-runtime-fixtures.js";
import type { WorkflowImprovementBoardView } from "./improvement-contracts.js";

const harm = improvementFeedbackFixture({ feedbackId: "harm", quality: "unknown", followedStepIds: [],
  processEvidence: { kind: "unverified" }, userAssessment: { judgment: "harmed", evidenceRef: "user:first" } });
const revised = { ...harm, feedbackId: "neutral", userAssessment: { judgment: "neutral" as const, evidenceRef: "user:second" } };

function reputation(feedback: readonly WorkflowImprovementFeedback[]) {
  const artifact = buildWorkflowImprovement(searchImprovementFixture());
  assert.ok(artifact.ok);
  return workflowImprovementReputation(artifact.value, feedback, harm.versionId);
}

test("paired gains and regressions remain available across a burst of unknown results", () => {
  const pair = measuredSearchComparison();
  const gain = improvementFeedbackFixture({ feedbackId: "gain", comparison: pair });
  const cost = improvementFeedbackFixture({ feedbackId: "regression", comparison: { ...pair, candidateExecutionId: "slower",
    candidateCost: 20 }, executionId: "slower", useId: "slow", evidenceRefs: ["receipt:slow"] });
  const noise = Array.from({ length: 20 }, (_, i) => improvementFeedbackFixture({ feedbackId: "new:" + i,
    executionId: "execution:" + i, useId: "use:" + i, quality: "unknown" }));
  const kept = workflowFeedbackWindow([gain, cost, ...noise]);
  assert.equal(kept.length, 16);
  assert.ok(kept.includes(gain));
  assert.ok(kept.includes(cost));
  assert.equal(kept.at(-1), noise.at(-1));
});

test("new judgments retire the earlier assessment before slicing the research window, preserving independent failures", () => {
  const failed = improvementFeedbackFixture({ feedbackId: "failure", quality: "failed" });
  const original = [harm, failed, revised];
  const recent = Array.from({ length: 20 }, (_, i) => improvementFeedbackFixture({ feedbackId: "new:" + i,
    executionId: "execution:" + i, useId: "use:" + i, quality: "unknown" }));

  for (const rows of [original, [...original, ...recent], [...recent, ...original]]) {
    const evidence = projectWorkflowImprovementFeedback(rows);
    assert.ok(evidence.ok);
    assert.ok(!evidence.value.some(item => item.ref === harm.feedbackId));
    assert.ok(evidence.value.some(item => item.ref === failed.feedbackId && item.kind === "quality_failure"));
    assert.ok(!workflowFeedbackWindow(rows).some(item => item.feedbackId === harm.feedbackId));
    assert.equal(reputation(rows).standing, "needs_revision");
    assert.equal(reputation(rows).userHarmed, 0);
  }
  assert.equal(original[0]?.userAssessment?.judgment, "harmed");
});

test("two uses in one execution cannot erase each other's harm or multiply credit", () => {
  const help = { ...harm, useId: "other-use", feedbackId: "help", userAssessment: { judgment: "helped" as const, evidenceRef: "user:third" } };
  const both = [harm, help];
  assert.equal(reputation(both).standing, "needs_revision");
  assert.equal(reputation(both).userHarmed, 1);
  assert.equal(reputation([...both, revised]).userHelped, 1);
  assert.equal(reputation([...both, revised]).userHarmed, 0);
  const secondHelp = { ...help, useId: "another", feedbackId: "fourth", userAssessment: { ...help.userAssessment, evidenceRef: "user:fourth" } };
  assert.equal(reputation([help, secondHelp]).userHelped, 1);
});

test("a mixed correction can proceed on its still-current direct instruction after a judgment is withdrawn", async () =>
  withImprovementBoard(async root => {
    const fx = runtimeFixture(root);
    const direct = { ref: "direct", kind: "user_input" as const, summary: "Use a current owner receipt first." };
    const opportunity = { ...fx.fixture.opportunity, trigger: "user_correction" as const, evidenceRefs: [harm.feedbackId, direct.ref] };
    const previous = { versionId: "prior", record: { type: "workflow_improvement_opportunity" as const, schemaVersion: 1 as const,
      opportunity, evidence: [direct, { ref: harm.feedbackId, kind: "user_correction" as const, summary: "Harmed" }] } };
    const view: WorkflowImprovementBoardView = { opportunities: [previous], versions: [], uses: [], recentIssues: [], feedback: [harm, revised] };
    let sent: readonly string[] = [];
    const runtime = createWorkflowImprovementRuntime({ ...fx.options, ...fx.ports,
      store: { ...fx.ports.store, read: async () => ({ ok: true, value: view }) },
      nominateOpportunity: async input => {
        sent = input.evidence.map(item => item.ref);
        return { ok: true, value: { status: "queued_for_central", issueId: "issue:current",
          inputVersionId: "input:current", sourceBindingRef: "binding:current", note: "Direct evidence only" } };
      } });
    try {
      fx.state.snapshot = { ...fx.state.snapshot, evidence: [direct] };
      const old = await runtime.opportunity("resume", { resumeOpportunityId: previous.versionId });
      assert.equal(old.ok, false);
      assert.equal((await runtime.opportunity("renewed", { ...opportunity, evidenceRefs: [direct.ref] })).ok, true);
      assert.deepEqual(sent, [direct.ref]);
      const unrelated = await runtime.opportunity("renamed", { ...opportunity, issueKey: "other", evidenceRefs: [direct.ref] });
      assert.equal(unrelated.ok, false);
    } finally { await runtime.close(); await fx.runtime.close(); }
  }));
