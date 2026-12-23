import assert from "node:assert/strict";
import test from "node:test";
import type { OrganizationProjection } from "../../learning/central/organization/contracts.js";
import { contentHashOf } from "../../learning/control/hash.js";
import { reduce } from "../../learning/control/reducer.js";
import { emptyBoardState, type BoardState } from "../../learning/control/state.js";
import { toolLearningFundingIdentity } from "../../learning/agent/subsystems/tool/domain/evolution/funding-identity.js";
import { planVersionId, toolLearningJobId, type ToolLearningPlan } from "../../learning/agent/subsystems/tool/domain/evolution/pipeline.js";
import { organizationFeedbackNavigation, organizationFeedbackQueue, type OrganizationFeedbackSelection } from "./organization-feedback-queue.js";
import { buildOrganizationDecisionRelationIndex } from "./organization-feedback-relations.js";
import { projectOrganizationDomainFeedback } from "./organization-feedback-sources.js";

const workspaceId = "test", scope = "workspace:late-tool", useId = "use:late", versionId = "version:late-tool";
const at = "2026-11-30T10:00:00.000Z";

function fixture(target = versionId, call = useId) {
  const plan: ToolLearningPlan = { type: "tool_learning_plan", schemaVersion: 1, scope: workspaceId, capability: "double",
    createdAt: at, targetVersionId: target, trigger: { runId: "test:original", proposalKey: "test:review",
      action: "user_requested", evidenceRefs: ["user:double"] } };
  const jobId = toolLearningJobId(plan), { issueId, identity } = toolLearningFundingIdentity(plan);
  const reported = reduce(emptyBoardState(), { type: "coordinate_learning", commandId: "command:report", issuedAt: at,
    action: { kind: "report", scope, issueId, problemKey: `tool:${identity}`, expectedRevision: 0,
      report: { reportId: `tool-report:${identity}`, source: { subsystem: "tool", taskId: plan.trigger.runId, versionId: jobId },
        facts: ["tool_learning_opt_in", planVersionId(jobId)], evidenceRefs: plan.trigger.evidenceRefs } } });
  assert.ok(reported.ok);

  // An existing version is the plan target. The decision did not produce it.
  const assets = [{ versionId: planVersionId(jobId), kind: "workflow" as const, content: plan },
    { versionId: target, kind: "tool_package" as const, content: { identity: "double" } }].map(row => ({ ...row, scope: workspaceId,
    schemaVersion: 1, createdAt: at, source: "inferred" as const, contentHash: contentHashOf(row.content),
    createdFromProposalId: `proposal:${row.versionId}` }));
  const use = { schemaVersion: 1 as const, useId: call, versionId: target, scope: workspaceId, workspaceId, sessionId: "session:late",
    toolCallId: "call:late", contentHash: assets[1]!.contentHash, inputHash: contentHashOf(3), outputHash: contentHashOf(6),
    execution: "returned" as const, quality: "unverified" as const, occurredAt: at, usageLessonRefs: ["lesson:late"] };
  const board: BoardState = { ...reported.state, assets, toolUses: [use],
    proposals: assets.map(asset => ({ proposalId: asset.createdFromProposalId, scope: workspaceId, domain: "tool", assetKind: asset.kind,
      candidateRef: asset.versionId, hypothesis: "double", observationRefs: [], risk: "high", requiredVerifiers: ["tool_validation_pipeline"],
      requestedAuthorities: [], lifecycle: "evaluating", source: "inferred" })),
    jobs: [{ jobId, observationId: "user:double", domain: "tool", scope: workspaceId, state: "queued", attempt: 0,
      maxAttempts: 3, breakerOpen: false, dedupeKey: "test:double" }] };
  const view: OrganizationProjection = { scope, feedback: [], feedbackHistory: [], knowledge: [], decisions: [
    { factId: "fact:decision", sequence: 1, value: { kind: "decision", decisionRef: "decision:late-tool", purposeRef: "intent:late-tool",
      context: { purpose: "Review later feedback", conditionKeys: [], known: [], residual: ["How was it used?"] },
      program: { programRef: "plan:selected", depth: "bounded", timing: "now" },
      expectation: { change: "Inspect later use", uncertainties: ["Impact is unknown"] },
      alternatives: [], issueRefs: [issueId], stageRefs: [], sourceRefs: [issueId], experienceUse: null } }] };

  function read(selection: OrganizationFeedbackSelection, state = board, workspace = workspaceId) {
    return organizationFeedbackQueue({ board: state, view, workspaceId: workspace, selection,
      relations: buildOrganizationDecisionRelationIndex(state, view), project: projectOrganizationDomainFeedback, check: () => {} });
  }

  return { board, issueId, use, read, view };
}

test("a late Tool use or exact version reopens the original issue without inventing a producer", () => {
  const { issueId, read } = fixture();
  const original = read({ issueRefs: [issueId] });
  assert.equal(original.decisions.length, 1);
  assert.deepEqual(original.entries.filter(row => row.feedback.result.kind === "adoption").map(row => row.relation), ["related_background"]);
  assert.deepEqual(read({ sourceRefs: [issueId, useId, versionId] }), original, "normal native wake has its own issue");
  assert.deepEqual(read({ issueRefs: [issueId], sourceRefs: [useId] }), original);
  for (const ref of [useId, versionId]) {
    const recovered = read({ sourceRefs: [ref] });
    assert.equal(recovered.decisions.length, 1, "exact late receipt should locate the issue");
    assert.deepEqual(recovered, original);
  }
});

test("only the available Tool owner's scoped version and invocation can navigate to an issue", () => {
  const { board, use, read } = fixture();
  assert.equal(read({ sourceRefs: ["double", "call:late", "user:double", "lesson:late", versionId + ":other"] }).decisions.length, 0);
  const selection = { sourceRefs: [useId, versionId] };
  assert.equal(read(selection, board, "other").decisions.length, 0);
  assert.equal(read(selection, { ...board, toolUses: [] }).decisions.length, 0);
  assert.equal(read(selection, { ...board, toolUses: [{ ...use, workspaceId: "other" }] }).decisions.length, 0);
  assert.equal(read(selection, { ...board, toolUses: [{ ...use, contentHash: contentHashOf("different") }] }).decisions.length, 0);
  assert.equal(read(selection, { ...board, learningIssues: board.learningIssues!.map(row => ({ ...row, scope: "other" })) }).decisions.length, 0);
  for (const proposal of board.proposals) {
    const retired = board.proposals.map(row => row === proposal ? { ...row, lifecycle: "retired" as const } : row);
    assert.equal(read(selection, { ...board, proposals: retired }).decisions.length, 0);
  }
});

type Receipt = ReturnType<typeof fixture>["use"];

function assessed(board: BoardState, receipts: readonly Receipt[], feedbackId: string, source = "verifier") {
  const first = receipts[0]!;
  const ref = `tool-feedback:${contentHashOf({ versionId: first.versionId, feedbackId }).slice(0, 40)}`;
  const content = { schemaVersion: 1, type: "tool_task_feedback", scope: first.scope, contentHash: first.contentHash, occurredAt: at,
    feedback: { schemaVersion: 1, feedbackId, versionId: first.versionId, sessionId: first.sessionId, taskId: "task:late",
      useIds: receipts.map(row => row.useId), situation: "strict JSON delivery", evidenceRefs: ["user:result"],
      source, outcome: "partial", attribution: "usage", recommendation: "change_usage", summary: "Unexpected fence" } };
  const asset = { ...board.assets[0]!, versionId: ref, content, contentHash: contentHashOf(content), createdFromProposalId: `proposal:${ref}` };
  const calls = new Map((board.toolUses ?? []).map(row => [row.useId, row]));
  for (const receipt of receipts) calls.set(receipt.useId, receipt);
  const state: BoardState = { ...board, toolUses: [...calls.values()], assets: [...board.assets, asset],
    proposals: [...board.proposals, { ...board.proposals[0]!, candidateRef: ref, proposalId: asset.createdFromProposalId }] };
  return { state, ref, unit: `tool-assessment:${feedbackId}` };
}

test("an isolated delayed verifier verdict recovers the whole task once through any original receipt locator", () => {
  const { board, use, issueId, read } = fixture();
  const delivery = `delivery:${contentHashOf("delivery:late")}`;
  const second = { ...use, useId: "use:second", toolCallId: "call:second" };
  const { state, ref, unit } = assessed(board, [use, second], delivery);
  const full = read({ issueRefs: [issueId] }, state);
  const outcomes = full.entries.filter(row => row.feedback.result.kind === "outcome");
  assert.deepEqual(outcomes.map(row => row.relation), ["related_background"]);
  assert.equal(full.entries.filter(row => row.feedback.result.kind === "adoption").length, 2);
  assert.ok(outcomes[0]!.feedback.result.kind === "outcome" && outcomes[0]!.feedback.result.exposureRef === null
    && outcomes[0]!.feedback.result.attribution === "unknown" && outcomes[0]!.feedback.result.summary.includes("partial"));
  for (const locator of [ref, unit, delivery]) {
    const recovered = read({ sourceRefs: [locator] }, state);
    assert.equal(recovered.decisions.length, 1, `missing issue for ${locator}`);
    assert.deepEqual(recovered, full);
  }
  assert.deepEqual(read({ sourceRefs: [ref, unit, delivery, ref] }, state), full);
  assert.deepEqual(read({ sourceRefs: [issueId, ref, unit] }, state), full);

  const selection = { sourceRefs: [ref, unit, delivery] };
  assert.equal(read(selection, state, "another-workspace").decisions.length, 0);
  assert.equal(read(selection, { ...state, toolUses: [use] }).decisions.length, 0);
  assert.equal(read(selection, { ...state, toolUses: [use, { ...second, sessionId: "unrelated" }] }).decisions.length, 0);
  for (const proposal of state.proposals) {
    const proposals = state.proposals.map(row => row === proposal ? { ...row, lifecycle: "retired" as const } : row);
    assert.equal(read(selection, { ...state, proposals }).decisions.length, 0);
  }
  assert.equal(read({ sourceRefs: [delivery] }, assessed(board, [use], delivery, "model").state).decisions.length, 0);
  const correction = assessed(board, [use], "correction:late", "user");
  assert.deepEqual(read({ sourceRefs: ["tool-correction:correction:late"] }, correction.state), read({ issueRefs: [issueId] }, correction.state));
});

test("one active issue cannot mask another tool's delayed verdict, invocation or version in the same recall", () => {
  const a = fixture(), b = fixture("version:other", "use:other"), c = fixture("version:unrelated", "use:unrelated");
  const compiled = [a, b, c];
  const combined: BoardState = { ...a.board, learningIssues: compiled.flatMap(item => item.board.learningIssues ?? []),
    toolUses: compiled.map(item => item.use), assets: compiled.flatMap(item => item.board.assets),
    proposals: compiled.flatMap(item => item.board.proposals), jobs: compiled.flatMap(item => item.board.jobs) };
  const view: OrganizationProjection = { ...a.view, decisions: compiled.map((item, i) => ({
    factId: `fact:decision:${i}`, sequence: i + 1,
    value: { ...item.view.decisions[0]!.value, decisionRef: `decision:${i}`, purposeRef: `intent:${i}` },
  })) };
  const { state, ref, unit } = assessed(combined, [b.use], "delayed-review");
  const read = (selection: OrganizationFeedbackSelection, board = state) => organizationFeedbackQueue({ board, view, workspaceId,
    selection, relations: buildOrganizationDecisionRelationIndex(board, view), project: projectOrganizationDomainFeedback, check: () => {} });
  const full = read({ issueRefs: [a.issueId, b.issueId] });
  assert.equal(full.decisions.length, 2);
  assert.deepEqual(full.entries.filter(row => row.feedback.result.kind === "outcome").map(row => row.feedback.decisionRef), ["decision:1"]);

  for (const locator of [b.use.useId, b.use.versionId, ref, unit]) {
    const found = read({ issueRefs: [a.issueId], sourceRefs: [locator] });
    assert.equal(found.decisions.length, 2, `unrelated active issue masked ${locator}`);
    assert.deepEqual(found, full);
    assert.deepEqual(read({ sourceRefs: [locator, a.issueId] }), full);
  }

  // Two versions may legitimately reuse a local feedback ID. A bare alias
  // cannot choose either package. Its immutable receipt still selects one.
  const collision = assessed(state, [c.use], "delayed-review").state;
  assert.equal(read({ sourceRefs: ["delayed-review", unit] }, collision).decisions.length, 0);
  assert.deepEqual(read({ sourceRefs: [ref, unit] }, collision), read({ issueRefs: [b.issueId] }, collision));
});

test("a shared version cannot bring another workspace's invocation or assessment into either lookup", () => {
  const { board, issueId, use, read } = fixture();
  const foreign = { ...use, useId: "use:foreign", workspaceId: "other" };
  const assessments = [use, foreign].map(receipt => {
    const feedbackId = `review:${receipt.useId}`;
    const ref = `tool-feedback:${contentHashOf({ versionId, feedbackId }).slice(0, 40)}`;
    const content = { schemaVersion: 1, type: "tool_task_feedback", scope: receipt.scope, contentHash: receipt.contentHash,
      occurredAt: at, feedback: { schemaVersion: 1, feedbackId, versionId, sessionId: receipt.sessionId, taskId: "task:late",
        useIds: [receipt.useId], situation: "double", evidenceRefs: ["user:result"], source: "user", outcome: "solved",
        attribution: "usage", recommendation: "retain", summary: "The double was correct" } };
    return { ...board.assets[0]!, versionId: ref, content, contentHash: contentHashOf(content), createdFromProposalId: `proposal:${ref}` };
  });
  const shared = { ...board, toolUses: [use, foreign], assets: [...board.assets, ...assessments],
    proposals: [...board.proposals, ...assessments.map(asset => ({ ...board.proposals[0]!,
      proposalId: asset.createdFromProposalId, candidateRef: asset.versionId }))] };
  assert.equal(read({ sourceRefs: [foreign.useId] }, shared).decisions.length, 0);
  assert.equal(read({ sourceRefs: [assessments[1]!.versionId, `tool-assessment:review:${foreign.useId}`] }, shared).decisions.length, 0);
  for (const selection of [{ sourceRefs: [versionId] }, { issueRefs: [issueId] }, { sourceRefs: [issueId, useId] }]) {
    const { entries } = read(selection, shared);
    assert.deepEqual(entries.flatMap(row => row.feedback.result.kind === "adoption" ? [row.feedback.result.exposureRef] : []), [useId]);
    assert.deepEqual(entries.flatMap(row => row.feedback.result.kind === "outcome" ? [row.feedback.result.exposureRef] : []), [useId]);
    assert.ok(entries.every(row => !row.feedback.sourceRefs.includes(foreign.useId)
      && !row.feedback.sourceRefs.includes(assessments[1]!.versionId)));
  }
});

test("ordinary wake and unrelated material need no reverse asset lookup", () => {
  const { board, issueId } = fixture();
  const withoutAssets = { ...board, get assets(): never { return assert.fail("unexpected reverse asset lookup"); } };
  for (const selection of [{ issueRefs: [issueId], sourceRefs: [useId] }, { sourceRefs: [issueId, useId] }, { sourceRefs: ["unrelated"] }]) {
    assert.equal(organizationFeedbackNavigation(withoutAssets, scope, workspaceId, selection).recovered.size, 0);
  }
  const recovered = organizationFeedbackNavigation(board, scope, workspaceId, { sourceRefs: [useId] });
  assert.deepEqual([...recovered.recovered], [issueId]);
  assert.equal(recovered.nativeChanges(), recovered.nativeChanges(), "reuse the same owner's change projection");
});
