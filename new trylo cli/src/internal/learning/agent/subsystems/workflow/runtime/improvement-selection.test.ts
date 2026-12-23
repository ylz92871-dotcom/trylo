import assert from "node:assert/strict";
import test from "node:test";
import { buildWorkflowImprovement } from "../improvement/index.js";
import type { WorkflowImprovement, WorkflowImprovementFeedback } from "../improvement/contracts.js";
import type { WorkflowImprovementBoardView } from "./improvement-contracts.js";
import { selectWorkflowImprovement } from "./improvement-selection.js";
import { searchImprovementFixture, improvementFeedbackFixture, measuredSearchComparison, hostPartialSearchProcessEvidence } from "../testing/improvement-fixtures.js";

function pair() {
  const fixture = searchImprovementFixture(), built = buildWorkflowImprovement(fixture);
  assert.ok(built.ok);
  const parent = built.value, action = "Inspect current generation status, then confirm the owner before reusing the location.";
  const next = buildWorkflowImprovement({ ...fixture, parent, parentVersionId: "version:parent",
    opportunity: { ...fixture.opportunity, opportunityId: "opportunity:child" },
    proposal: { ...fixture.proposal, procedure: { ...fixture.proposal.procedure,
      steps: fixture.proposal.procedure.steps.map((step, index) => index === 0 ? { ...step, action } : step) },
      changes: [{ ...fixture.proposal.changes[0]!, kind: "replace", stepIds: ["confirm-owner"],
        before: parent.proposal.procedure.steps[0]!.action, after: action }] } });
  assert.ok(next.ok);
  const view: WorkflowImprovementBoardView = { versions: [
    { versionId: "version:parent", artifact: parent, status: "eligible" },
    { versionId: "version:child", artifact: next.value, status: "eligible" },
  ], opportunities: [], uses: [], feedback: [], recentIssues: [] };

  return { fixture, parent, child: next.value, view };
}

function judgment(versionId: string, kind: "helped" | "harmed", execution: string): WorkflowImprovementFeedback {
  return improvementFeedbackFixture({ feedbackId: `feedback:${execution}`, useId: `use:${execution}`, versionId, executionId: execution,
    quality: "unknown", evidenceRefs: [], processEvidence: { kind: "unverified" }, userAssessment: { judgment: kind, evidenceRef: `user:${execution}` } });
}

test("a harmful revision can fall back to a still applicable user-supported ancestor without changing an active pointer", () => {
  const fx = pair(), view = { ...fx.view, feedback: [judgment("version:parent", "helped", "execution:parent"), judgment("version:child", "harmed", "execution:child")] };
  const selected = selectWorkflowImprovement(view, fx.fixture.opportunity.task, {});
  assert.equal(selected?.versionId, "version:parent");
  assert.equal(selected?.fallbackFromVersionId, "version:child");
  assert.equal(selected?.reputation.standing, "user_supported");
  assert.equal(view.versions[1]?.versionId, "version:child", "fallback is a read projection, not a rewritten head");
});

test("a narrower revision does not hide a supported ancestor outside its scope", () => {
  const fixture = searchImprovementFixture();
  const parent = buildWorkflowImprovement({ ...fixture, proposal: { ...fixture.proposal,
    procedure: { ...fixture.proposal.procedure, requiredConditions: { evidenceMode: "read_only" } } } });
  assert.ok(parent.ok);

  const child = buildWorkflowImprovement({ ...fixture, parent: parent.value, parentVersionId: "version:parent",
    opportunity: { ...fixture.opportunity, opportunityId: "opportunity:narrower" } });
  assert.ok(child.ok);

  const task = { ...fixture.opportunity.task, conditions: { evidenceMode: "read_only", repoLayout: "standalone" } };
  const view: WorkflowImprovementBoardView = { versions: [
    { versionId: "version:parent", artifact: parent.value, status: "eligible" },
    { versionId: "version:child", artifact: child.value, status: "eligible" },
  ], opportunities: [], uses: [], recentIssues: [], feedback: [{ ...judgment("version:parent", "helped", "execution:parent"), task }] };

  const selected = selectWorkflowImprovement(view, task, {});

  assert.equal(selected?.versionId, "version:parent");
  assert.equal(selected?.fallbackFromVersionId, "version:child");
  assert.equal(selectWorkflowImprovement(view, task, { versionId: "version:child" }), undefined);
});

test("fallback never crosses a later unfulfilled user correction or revives a harmed ancestor", () => {
  const fx = pair(), feedback = [judgment("version:parent", "helped", "execution:parent"), judgment("version:child", "harmed", "execution:child")];
  const correction = { ...fx.fixture.opportunity, opportunityId: "opportunity:later-correction", trigger: "user_correction" as const, evidenceRefs: ["user:later"] };
  const pending: WorkflowImprovementBoardView = { ...fx.view, feedback, opportunities: [{ versionId: "input:later", record: {
    type: "workflow_improvement_opportunity", schemaVersion: 1, opportunity: correction,
    evidence: [{ ref: "user:later", kind: "user_correction", summary: "The user requires a different recovery condition." }],
  } }] };

  assert.equal(selectWorkflowImprovement(pending, fx.fixture.opportunity.task, {}), undefined);
  assert.equal(selectWorkflowImprovement({ ...fx.view, feedback: [...feedback, judgment("version:parent", "harmed", "execution:parent-later")] }, fx.fixture.opportunity.task, {}), undefined);
});

test("a new untried child is a bounded trial while independent reliable issues outrank unrelated fresh proposals", () => {
  const fx = pair(), feedback = [judgment("version:parent", "helped", "execution:parent")];

  assert.equal(selectWorkflowImprovement({ ...fx.view, feedback }, fx.fixture.opportunity.task, {})?.versionId, "version:child");
  const other: WorkflowImprovement = { schemaVersion: 1, type: "workflow_improvement", claim: "proposed_improvement",
    opportunity: { ...fx.child.opportunity, issueKey: "another-source-navigation-issue" },
    proposal: fx.child.proposal, evidence: fx.child.evidence };
  const separate: WorkflowImprovementBoardView = { ...fx.view, versions: [fx.view.versions[0]!, { versionId: "version:other", artifact: other, status: "eligible" }], feedback };

  assert.equal(selectWorkflowImprovement(separate, fx.fixture.opportunity.task, {})?.versionId, "version:parent");
});

test("cross-host reuse starts without positive quality or user-help credit from the original task family", () => {
  const fx = pair();
  const task = { ...fx.fixture.opportunity.task, taskFamily: { ...fx.fixture.opportunity.task.taskFamily, id: "feature-investigation", intentClass: "implement_feature" } };
  const view = { ...fx.view, versions: [fx.view.versions[0]!], feedback: [judgment("version:parent", "helped", "execution:parent")] };
  const selected = selectWorkflowImprovement(view, task, {});
  assert.equal(selected?.versionId, "version:parent");
  assert.equal(selected?.reputation.standing, "untried");
  assert.equal(selected?.reputation.userHelped, 0);
  assert.equal(selected?.reputation.qualityPasses, 0);
});

test("a pending specific user correction constrains overlapping general procedures, not other contexts", () => {
  const fx = pair();
  const general = fx.fixture.opportunity.task;
  const specific = { ...general, conditions: { ...general.conditions, generated: "yes" } };
  const correction: WorkflowImprovement["opportunity"] = { ...fx.fixture.opportunity, task: specific,
    opportunityId: "operator:generated", trigger: "user_correction", evidenceRefs: ["correct"] };
  const view: WorkflowImprovementBoardView = { ...fx.view, opportunities: [{ versionId: "specific", record: {
    type: "workflow_improvement_opportunity", schemaVersion: 1, opportunity: correction,
    evidence: [{ ref: "correct", kind: "user_correction", summary: "Check generator status first." }] } }] };
  assert.equal(selectWorkflowImprovement(view, specific, {})?.versionId, undefined);
  assert.ok(selectWorkflowImprovement(view, { ...general, conditions: { ...general.conditions, generated: "no" } }, {}));
  assert.equal(selectWorkflowImprovement(view, general, {}), undefined, "probe a possible correction before automatic handoff");
});

test("one matched improvement can protect a trial, without claiming support or disabling a targeted trial", () => {
  const fx = pair(), task = fx.fixture.opportunity.task;
  const vote = improvementFeedbackFixture({ versionId: "version:parent", comparison: measuredSearchComparison() });
  const current = { ...fx.view, feedback: [vote] };
  const selected = selectWorkflowImprovement(current, task, {});

  assert.equal(selected?.versionId, vote.versionId);
  assert.equal(selected.reputation.standing, "trial");
  assert.equal(selected.reputation.improvements, 1);
  assert.equal(selectWorkflowImprovement(current, task, { versionId: "version:child" })?.versionId, "version:child");
  const positive = judgment("version:child", "helped", "execution:child");
  const welcomed = { ...current, feedback: [vote, positive] };
  assert.equal(selectWorkflowImprovement(welcomed, task, {})?.versionId, positive.versionId);
  const retracted = { ...positive, feedbackId: "withdraw", userAssessment: { judgment: "neutral" as const, evidenceRef: "user:withdraw" } };
  assert.equal(selectWorkflowImprovement({ ...current, feedback: [vote, positive, retracted] }, task, {})?.versionId, vote.versionId);

  const incomplete = { ...vote, processEvidence: { kind: "unverified" as const } };
  const unpaired = improvementFeedbackFixture({ versionId: vote.versionId });
  const changed = { ...task, conditions: { ...task.conditions, release: "future" } };
  for (const observation of [incomplete, unpaired]) {
    assert.equal(selectWorkflowImprovement({ ...fx.view, feedback: [observation] }, task, {})?.versionId, "version:child");
  }
  assert.equal(selectWorkflowImprovement(current, changed, {})?.versionId, "version:child");
});

test("a withdrawn operator judgment no longer supplies the sole pending correction", () => {
  const fx = pair(), task = fx.fixture.opportunity.task;
  const harm = judgment("version:child", "harmed", "execution:one");
  const neutral = { ...harm, feedbackId: "later", userAssessment: { judgment: "neutral" as const, evidenceRef: "action:later" } };
  const correction = { ...fx.fixture.opportunity, opportunityId: "operator:review", trigger: "user_correction" as const,
    evidenceRefs: [harm.feedbackId] };
  const view: WorkflowImprovementBoardView = { ...fx.view, feedback: [harm, neutral], opportunities: [{ versionId: "input", record: {
    type: "workflow_improvement_opportunity", schemaVersion: 1, opportunity: correction,
    evidence: [{ ref: harm.feedbackId, kind: "user_correction", summary: "The user judged this adoption harmful." }] } }] };
  assert.equal(selectWorkflowImprovement(view, task, {})?.versionId, "version:child");

  const prior = judgment("version:parent", "helped", "execution:parent");
  const repeated = { ...harm, feedbackId: "repeated", userAssessment: { judgment: "harmed" as const, evidenceRef: "action:again" } };
  for (const history of [[harm, repeated], [harm, neutral, repeated]]) {
    assert.equal(selectWorkflowImprovement({ ...view, feedback: [prior, ...history] }, task, {}), undefined,
      "a current complaint still constrains automatic fallback after repeated or renewed harm");
  }
  assert.equal(selectWorkflowImprovement({ ...view, feedback: [prior, harm, repeated, neutral] }, task, {})?.versionId, "version:child");

  const direct = { ...correction, evidenceRefs: [harm.feedbackId, "direct:review"] };
  const stillPending: WorkflowImprovementBoardView = { ...view, opportunities: [{ versionId: "mixed", record: {
    ...view.opportunities[0]!.record, opportunity: direct,
    evidence: [...view.opportunities[0]!.record.evidence, { ref: "direct:review", kind: "user_input", summary: "Never skip the comparison." }] } }] };
  assert.equal(selectWorkflowImprovement(stillPending, task, {}), undefined);
});

test("an independent partial path identifies a reusable fragment without merging records or transferring credit", () => {
  const fx = pair(), task = fx.fixture.opportunity.task;
  const partial = improvementFeedbackFixture({ versionId: "version:child", processEvidence: hostPartialSearchProcessEvidence() });
  const orphan = improvementFeedbackFixture({ feedbackId: "other", executionId: "run:other", useId: "use:other",
    versionId: partial.versionId, evidenceRefs: ["check:other"],
    processEvidence: { ...hostPartialSearchProcessEvidence(["scoped-search"]), evidenceRefs: ["receipt:other"] } });
  const selected = (feedback: readonly WorkflowImprovementFeedback[], current = task) =>
    selectWorkflowImprovement({ ...fx.view, feedback }, current, {});
  const result = selected([partial, orphan]);
  assert.ok(result);
  assert.equal(result.reputation.standing, "trial");
  assert.equal(result.reputation.processQualityPasses, 0);
  assert.deepEqual(result.fragment?.stepIds, ["confirm-owner"]);
  assert.equal(result.fragment?.feedbackId, partial.feedbackId);
  assert.equal(selected([orphan])?.fragment, undefined);
  assert.equal(selected([{ ...partial, quality: "unknown" }])?.fragment, undefined);
  assert.equal(selected([partial], { ...task, conditions: { ...task.conditions, channel: "new" } })?.fragment, undefined);
  assert.equal(selected([{ ...partial, quality: "failed" }]), undefined);
});
