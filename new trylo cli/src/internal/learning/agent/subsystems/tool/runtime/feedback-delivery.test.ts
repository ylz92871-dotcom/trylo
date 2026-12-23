import assert from "node:assert/strict";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createBoardReader, withBoardWriter } from "../../../../../adapters/learning-store/file-event-store.js";
import { createFilePermissionStore } from "../../../../../adapters/permission-store/file-ledger.js";
import { productionTestTime as issuedAt, seedToolProduction } from "../testing/production-fixtures.js";
import { toolProductionScope } from "../domain/evolution/production-plan.js";
import { activateToolProduction, reviewToolProductionActivation } from "./production-activation.js";
import { openToolProductionUse } from "./production-use.js";
import { readToolTaskFeedback, recordToolTaskFeedback, type ToolTaskFeedback } from "./tool-task-feedback.js";
import { recordAndScheduleToolTaskDelivery, recordAndScheduleToolTaskFeedback, resumeToolFeedbackLearning } from "./feedback-learning.js";
import { planForJob } from "./pipeline-queue.js";
import { checkedToolDeliveries } from "./feedback-delivery.js";
import { readToolDecisionHistory } from "./decision-history.js";

async function fixture(t: TestContext) {
  const fx = await seedToolProduction(t);
  await fx.admit();
  const { versionId, workspaceId, boardRoot } = fx.selection;
  const review = await reviewToolProductionActivation(fx.selection);
  assert.ok(review.ok);
  const permission = createFilePermissionStore({ path: path.join(fx.root, "permission.ndjson") });
  const approved = await permission.issue({ action: "activate", candidateId: review.reviewId, packageVersionId: versionId,
    scope: toolProductionScope(fx.plan), issuedAt, expiry: "2026-10-31T00:01:00.000Z" });
  assert.ok(approved.ok);
  assert.ok((await activateToolProduction({ ...fx.selection, reviewId: review.reviewId, permission,
    token: { grantId: approved.grant.grantId }, issuedAt })).ok);

  let id = 0;
  const sessionId = "imports";
  const mount = async (taskSituation: string) => {
    const opened = await openToolProductionUse({ ...fx.selection, sessionId, taskSituation, now: () => 0,
      newId: () => "use-" + ++id, warn: message => assert.fail(message),
      executor: { execute: async (_candidate, input) => ({ kind: "value", value: Number(input) * 2 }) } });
    assert.ok(opened.ok, JSON.stringify(opened.ok ? {} : opened));
    t.after(opened.mount.close);
    return opened.mount;
  };
  const use = async (input: number) => {
    const opened = await mount("Import");
    const result = await opened.tools.execute({ name: opened.binding.name, toolCallId: "call-" + (id + 1),
      arguments: { input } }, new AbortController().signal);
    assert.ok(result.outcome === "result");
    return { workspaceId, sessionId, taskId: "task-" + id, useIds: ["use-" + id], answer: result.output,
      requirement: "tool_json" as const, terminal: "delivered" as const };
  };
  const report = (feedbackId: string, useIds: string[], overrides: Partial<ToolTaskFeedback> = {}): ToolTaskFeedback => ({
    schemaVersion: 1, versionId, sessionId, useIds, taskId: feedbackId, feedbackId, source: "verifier", situation: "Import",
    evidenceRefs: useIds, outcome: "solved", attribution: "usage", recommendation: "retain", summary: "Accepted numeric field.", ...overrides,
  });
  const state = async () => {
    const result = await createBoardReader(boardRoot).load();
    assert.ok(result.ok);
    return result.state;
  };
  return { boardRoot, versionId, mount, use, report, state };
}

test("a later inconclusive check keeps the exact scoped correction on the next production call", async t => {
  const { boardRoot, mount, use, report } = await fixture(t);
  const first = await use(3), second = await use(5);
  assert.ok((await recordToolTaskFeedback(boardRoot, report("diagnosed", first.useIds, {
    outcome: "unsolved", recommendation: "change_usage", summary: "Preserve the declared scale." }), issuedAt)).ok);
  assert.ok((await recordToolTaskFeedback(boardRoot, report("unfinished", second.useIds, {
    outcome: "unknown", attribution: "environment", recommendation: "unknown", summary: "Interrupted." }), issuedAt)).ok);
  assert.match((await mount("Import")).binding.description, /Preserve the declared scale/);
});

test("an accepted contract for the current situation takes priority over another task's failure", async t => {
  const { boardRoot, mount, use, report } = await fixture(t);
  const a = await use(1), b = await use(2);
  assert.ok((await recordToolTaskFeedback(boardRoot, report("ok", a.useIds), issuedAt)).ok);
  assert.ok((await recordToolTaskFeedback(boardRoot, report("other", b.useIds, { situation: "Export", outcome: "partial",
    recommendation: "change_usage", summary: "Render a chart." }), issuedAt)).ok);
  assert.match((await mount("Export")).binding.description, /Render a chart/);
  assert.match((await mount("Import")).binding.description, /Accepted numeric field/);
});

for (const entityType of ["asset", "proposal"] as const) test("late " + entityType + " withdrawal removes just that assessment", async t => {
  const { boardRoot, versionId, mount, use, report } = await fixture(t);
  const a = await use(4), b = await use(7);
  const retired = report("retract", a.useIds, { source: "user", outcome: "unsolved", recommendation: "change_usage", summary: "Round every value." });
  const saved = await recordToolTaskFeedback(boardRoot, retired, issuedAt);
  assert.ok(saved.ok);
  const frozen = await mount("Import");
  assert.match(frozen.binding.description, /Round every value/);
  const entityId = entityType === "asset" ? saved.feedbackVersionId : "proposal:" + saved.feedbackVersionId;
  const removed = await withBoardWriter(boardRoot, store => store.apply({ type: "tombstone", commandId: "remove",
    entityType, entityId, reason: "withdrawn", issuedAt }));
  assert.ok(removed.ok);
  const recovered = await resumeToolFeedbackLearning(boardRoot, "test");
  assert.ok(recovered.ok);
  assert.deepEqual(recovered.failures, []);
  assert.deepEqual(recovered.jobIds, []);
  assert.ok(!(await recordToolTaskFeedback(boardRoot, retired, issuedAt)).ok);
  assert.ok((await recordToolTaskFeedback(boardRoot, report("confirmed", b.useIds), issuedAt)).ok);
  const history = await readToolTaskFeedback(boardRoot, versionId);
  assert.ok(history.ok);
  assert.deepEqual(history.records.map(item => item.feedbackId), ["confirmed"]);
  const next = await mount("Import");
  assert.match(next.binding.description, /Accepted numeric field/);
  assert.doesNotMatch(next.binding.description, /Round every value/);
  assert.match(frozen.binding.description, /Round every value/);
  assert.equal((await use(8)).answer, "16");
});

test("independent acceptance of the exact returned values disarms a later implementation guess, not new evidence", async t => {
  const { boardRoot, use, report, state } = await fixture(t);
  const a = await use(11);
  const checked = await recordAndScheduleToolTaskDelivery(boardRoot, a, issuedAt);
  assert.ok(checked.ok);
  const guess = { source: "model", outcome: "unsolved", attribution: "implementation", recommendation: "improve",
    summary: "The returned value seems wrong." } as const;
  const post = (f: ToolTaskFeedback) => recordAndScheduleToolTaskFeedback(boardRoot, f, issuedAt);
  const repeated = await post(report("guess", a.useIds, guess));
  assert.ok(repeated.ok);
  assert.equal(repeated.learning.kind, "not_requested");
  const recovered = await resumeToolFeedbackLearning(boardRoot, "test");
  assert.ok(recovered.ok);
  assert.deepEqual(recovered.jobIds, []);
  assert.equal((await state()).jobs.length, 0);

  const b = await use(12);
  const mixed = await post(report("mixed", [...a.useIds, ...b.useIds], guess));
  assert.ok(mixed.ok);
  assert.equal(mixed.learning.kind, "queued");
  const independent = await post(report("new-standard", a.useIds, { ...guess, source: "user", situation: "Different standard" }));
  assert.ok(independent.ok);
  assert.equal(independent.learning.kind, "queued");
  const after = await state();
  assert.deepEqual(after.jobs.map(job => planForJob(after, job.jobId)?.trigger.action), ["heavy_upgrade", "heavy_upgrade"]);
});

test("a withdrawn delivery stays bound to its calls and cannot be replayed under a fresh task", async t => {
  const { boardRoot, versionId, use } = await fixture(t);
  const input = await use(11);
  const receipt = await recordAndScheduleToolTaskDelivery(boardRoot, input, issuedAt);
  assert.ok(receipt.ok);
  const removed = await withBoardWriter(boardRoot, store => store.apply({ type: "tombstone", commandId: "withdraw-delivery",
    entityType: "asset", entityId: receipt.feedbackVersionId, reason: "invalid acceptance", issuedAt }));
  assert.ok(removed.ok);
  const next = await recordAndScheduleToolTaskDelivery(boardRoot, { ...input, taskId: "renamed" }, issuedAt);
  assert.ok(!next.ok && next.code === "tool_feedback_conflict");
  const fresh = await recordAndScheduleToolTaskDelivery(boardRoot, await use(11), issuedAt);
  assert.ok(fresh.ok && !fresh.duplicate);
  const history = await readToolTaskFeedback(boardRoot, versionId);
  assert.ok(history.ok);
  assert.deepEqual(history.entries.map(item => item.feedbackVersionId), [fresh.feedbackVersionId]);
});

test("resolved model reports cannot consume the recovery window ahead of a genuine new use", async t => {
  const { boardRoot, use, report, state } = await fixture(t);
  const verified = await use(11);
  assert.ok((await recordAndScheduleToolTaskDelivery(boardRoot, verified, issuedAt)).ok);
  const concern = { source: "model", attribution: "implementation", outcome: "unsolved", recommendation: "improve",
    summary: "The conversion looks wrong." } as const;
  for (let i = 0; i < 17; i++) {
    assert.ok((await recordToolTaskFeedback(boardRoot, report("old-" + i, verified.useIds, concern), issuedAt)).ok);
  }
  const next = await use(17);
  assert.ok((await recordToolTaskFeedback(boardRoot, report("new-use", next.useIds, concern), issuedAt)).ok);
  const result = await resumeToolFeedbackLearning(boardRoot, "test");
  assert.ok(result.ok);
  assert.equal(result.truncated, false);
  const after = await state();
  assert.deepEqual(after.jobs.map(job => planForJob(after, job.jobId)?.trigger.runId), ["new-use"]);
});

test("an explicit JSON-only request prefers its verified delivery correction over unrelated formatting advice", async t => {
  const { boardRoot, mount, use, report } = await fixture(t);
  const valid = await use(11);
  const wrongFormat = { ...valid, answer: "```json\n" + valid.answer + "\n```" };
  assert.ok((await recordAndScheduleToolTaskDelivery(boardRoot, wrongFormat, issuedAt)).ok);
  const unrelated = await use(9);
  assert.ok((await recordToolTaskFeedback(boardRoot, report("slides", unrelated.useIds, { situation: "Presentation",
    outcome: "partial", recommendation: "change_usage", summary: "Use tables." }), issuedAt)).ok);
  assert.match((await mount("Recalculate. Return only JSON.")).binding.description, /raw JSON without Markdown/);
  assert.match((await mount("Presentation")).binding.description, /Use tables/);
});

test("a user disputing one accepted result reopens only that value question until the dispute is withdrawn", async t => {
  const { boardRoot, use, report, state } = await fixture(t);
  const original = await use(11), independent = await use(11);
  for (const input of [original, independent]) assert.ok((await recordAndScheduleToolTaskDelivery(boardRoot, input, issuedAt)).ok);

  const concern = { source: "model", attribution: "implementation", outcome: "unsolved", recommendation: "improve" } as const;
  const first = report("suspect", original.useIds, concern);
  const second = report("independent", independent.useIds, concern);
  assert.equal(checkedToolDeliveries(await state())(first), true);
  const disputed = await recordToolTaskFeedback(boardRoot, report("mismatch", original.useIds, {
    source: "user", attribution: "implementation", outcome: "unsolved", recommendation: "avoid",
    summary: "The verified count excludes returned items.", evidenceRefs: ["user:missing-returns"] }), issuedAt);
  assert.ok(disputed.ok);
  const after = checkedToolDeliveries(await state());
  assert.equal(after(first), false);
  assert.equal(after(second), true);

  const restored = await withBoardWriter(boardRoot, store => store.apply({ type: "tombstone", entityType: "asset",
    entityId: disputed.feedbackVersionId, commandId: "withdraw-dispute", issuedAt, reason: "user confirms the original count" }));
  assert.ok(restored.ok);
  assert.equal(checkedToolDeliveries(await state())(first), true);
  assert.deepEqual((await state()).jobs, [], "a change to a derived view cannot itself spend budget");
});

test("a corrected value warrants one investigation, a distinct formatting correction does not question the value", async t => {
  const { boardRoot, use, report, state } = await fixture(t);
  const original = await use(11);
  assert.ok((await recordAndScheduleToolTaskDelivery(boardRoot, original, issuedAt)).ok);
  const guess = report("guess", original.useIds, { source: "model", attribution: "implementation",
    outcome: "unsolved", recommendation: "improve", summary: "Check the arithmetic." });
  assert.ok((await recordToolTaskFeedback(boardRoot, report("layout", original.useIds, { source: "user",
    outcome: "partial", recommendation: "change_usage", summary: "Change the layout." }), issuedAt)).ok);
  assert.equal(checkedToolDeliveries(await state())(guess), true);
  assert.ok((await recordToolTaskFeedback(boardRoot, report("value", original.useIds, { source: "user",
    attribution: "implementation", outcome: "unsolved", recommendation: "avoid", summary: "The conversion is wrong." }), issuedAt)).ok);
  const result = await recordAndScheduleToolTaskFeedback(boardRoot, guess, issuedAt);
  assert.ok(result.ok);
  assert.equal(result.learning.kind, "queued");
  assert.ok((await recordAndScheduleToolTaskFeedback(boardRoot, guess, issuedAt)).ok);
  assert.equal((await state()).jobs.length, 1);
});

test("the next catalog and the upgrade decision agree after a correction and a late grade of the same task", async t => {
  const { boardRoot, use, report, mount } = await fixture(t);
  const first = await use(11);
  const accepted = report("early", first.useIds, { situation: "Import Records" });
  const count = async () => (await readToolDecisionHistory(boardRoot, boardRoot, (await mount("Import Records")).binding.name, first.workspaceId)).successfulTrajectories;
  assert.ok((await recordToolTaskFeedback(boardRoot, accepted, issuedAt)).ok);
  assert.equal(await count(), 1);
  assert.ok((await recordToolTaskFeedback(boardRoot, { ...accepted, feedbackId: "incomplete",
    outcome: "unknown", recommendation: "unknown" }, issuedAt)).ok);
  assert.equal(await count(), 1, "absence of evidence must not erase an actual grade");
  assert.ok((await recordToolTaskFeedback(boardRoot, { ...accepted, source: "user", feedbackId: "rejected", situation: "import  records",
    outcome: "unsolved", recommendation: "avoid", summary: "Missing the oldest entry." }, issuedAt)).ok);
  assert.equal(await count(), 0);
  assert.ok((await recordToolTaskFeedback(boardRoot, { ...accepted, feedbackId: "late" }, issuedAt)).ok);
  assert.equal(await count(), 0);
  assert.match((await mount("Import Records")).binding.description, /Missing the oldest entry/);
});

test("an invalid answer without a code fence stays invalid in the independent feedback", async t => {
  const { boardRoot, versionId, use } = await fixture(t);
  const input = await use(11);
  assert.ok((await recordAndScheduleToolTaskDelivery(boardRoot, { ...input, answer: "broken" }, issuedAt)).ok);
  const feedback = await readToolTaskFeedback(boardRoot, versionId);
  assert.ok(feedback.ok);
  assert.match(feedback.records[0]!.summary, /format=invalid/);
  assert.equal(feedback.records[0]!.outcome, "partial");
});

test("the user's applicable correction beats generic JSON advice without hiding it for other tasks", async t => {
  const { boardRoot, use, mount, report } = await fixture(t);
  const input = await use(11);
  assert.ok((await recordAndScheduleToolTaskDelivery(boardRoot, { ...input, answer: "invalid" }, issuedAt)).ok);
  assert.ok((await recordToolTaskFeedback(boardRoot, report("user-reject", input.useIds, {
    source: "user", situation: "Import cargo", outcome: "unsolved", recommendation: "avoid", summary: "Cargo must use certified totals." }), issuedAt)).ok);
  assert.match((await mount("Import cargo. Return only JSON.")).binding.description, /Cargo must use certified totals/);
  assert.match((await mount("Review aircraft. Return only JSON.")).binding.description, /raw JSON without Markdown/);
});
