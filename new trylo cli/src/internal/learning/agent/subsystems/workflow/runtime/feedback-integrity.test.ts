import assert from "node:assert/strict";
import test from "node:test";
import { withBoardWriter } from "../../../../../adapters/learning-store/file-event-store.js";
import { commitWorkflowImprovementRecord } from "../adapters/improvement-board.js";
import { record } from "../domain/trace-parse.js";
import { improvementFeedbackFixture } from "../testing/improvement-fixtures.js";
import { deferred, resultRecord, runtimeFixture, withImprovementBoard } from "../testing/improvement-runtime-fixtures.js";
import { projectWorkflowImprovementFeedback } from "./improvement-feedback-evidence.js";
import { workflowImprovementRecordId } from "./improvement-identities.js";
import type { WorkflowImprovementRuntimeOptions } from "./improvement-contracts.js";

const executionId = "session:contract/application";
const receipt = { ref: "receipt:application", sequence: 110, executionId, toolCallId: "search", tool: "search_text",
  outcome: "succeeded" as const };
const report = (useId: string, evidenceRefs = [receipt.ref]) => ({ useId, exposure: "reported_used", evidenceRefs,
  followedStepIds: ["confirm-owner"], explanation: "The current invocation reached the owner check." });

async function withUse(assessQuality: WorkflowImprovementRuntimeOptions["assessQuality"],
  run: (fx: ReturnType<typeof runtimeFixture>, useId: string, boardRoot: string) => Promise<void>) {
  await withImprovementBoard(async boardRoot => {
    const fx = runtimeFixture(boardRoot, assessQuality === undefined ? {} : { assessQuality });
    try {
      resultRecord(await fx.runtime.opportunity("learn", fx.fixture.opportunity));
      await fx.runtime.settlePending();
      const frozen = resultRecord(await fx.runtime.context("freeze", { task: fx.fixture.opportunity.task, boundary: "before search" }));

      assert.ok(record(frozen.use));
      fx.state.snapshot = { ...fx.state.snapshot, executionId, watermark: 140, receipts: [receipt] };

      await run(fx, String(frozen.use.useId), boardRoot);
    } finally { await fx.runtime.close(); }
  });
}

test("a quality checker sees only the final report's actual post-adoption business execution", async () => {
  const checked: string[][] = [];
  await withUse(async input => {
    checked.push(input.receipts.map(item => item.ref));
    return { ok: true, value: { quality: "unknown" } };
  }, async (fx, useId) => {
    const mixed = [
      { ...receipt, ref: "receipt:started-before-use", issuedSequence: 90 },
      { ...receipt, ref: "receipt:other-execution", executionId: "session:contract/unrelated" },
      { ...receipt, ref: "receipt:workflow", tool: "workflow_learning" },
      receipt,
    ];
    fx.state.snapshot = { ...fx.state.snapshot, receipts: mixed };
    resultRecord(await fx.runtime.feedback("feedback", report(useId)));

    assert.deepEqual(checked, [[receipt.ref]]);
  });
});

for (const [label, invalid] of [
  ["a result of a call issued before the frozen handoff", { issuedSequence: 99 }],
  ["the workflow hook itself", { tool: "workflow_learning" }],
  ["a foreign session", { executionId: "session:other/application" }],
] as const) {
  test(`explicit feedback cannot claim ${label}`, async () => withUse(undefined, async (fx, useId) => {
    fx.state.snapshot = { ...fx.state.snapshot, receipts: [{ ...receipt, ...invalid }] };
    const result = await fx.runtime.feedback("invalid", report(useId));
    assert.equal(result.ok, false);

    const view = await fx.ports.store.read();
    assert.ok(view.ok);
    assert.equal(view.value.feedback.length, 0);
    fx.state.snapshot = { ...fx.state.snapshot, receipts: [receipt] };
    resultRecord(await fx.runtime.feedback("retry", report(useId)));
  }));
}

test("a delayed checker cannot append a second model report after the first commit", async () => {
  const started = deferred<void>(), finish = deferred<void>();
  let calls = 0;

  await withUse(async () => {
    if (++calls === 1) {
      started.resolve();
      await finish.promise;
    }
    return { ok: true, value: { quality: "passed" } };
  }, async (fx, useId) => {
    const delayed = fx.runtime.feedback("older", report(useId));
    await started.promise;

    const winner = await fx.runtime.feedback("newer", report(useId));
    finish.resolve();
    const rejected = await delayed;

    resultRecord(winner);
    assert.equal(rejected.ok, false);
    if (!rejected.ok) assert.equal(rejected.code, "workflow_feedback_already_recorded");

    const view = await fx.ports.store.read();
    assert.ok(view.ok);
    assert.equal(view.value.feedback.length, 1);
    const original = view.value.feedback[0]!;
    const replay = await fx.ports.store.save({ type: "workflow_improvement_feedback", schemaVersion: 1, feedback: original },
      new Date(fx.options.now()).toISOString());
    assert.ok(replay.ok, "retrying the exact immutable write remains idempotent");
  });
});

test("a withdrawn source cannot acquire a new report while a checker is pending", async () => {
  const started = deferred<void>(), finish = deferred<void>();

  await withUse(async () => {
    started.resolve();
    await finish.promise;
    return { ok: true, value: { quality: "passed" } };
  }, async (fx, useId, boardRoot) => {
    const checking = fx.runtime.feedback("pending", report(useId));
    await started.promise;

    const view = await fx.ports.store.read();
    assert.ok(view.ok);
    const entityId = workflowImprovementRecordId(view.value.uses[0]!);
    const withdrawn = await withBoardWriter(boardRoot, store => store.apply({ type: "tombstone", commandId: "forget-use",
      issuedAt: new Date(fx.options.now()).toISOString(), entityType: "asset", entityId, reason: "Forget this use" }));
    finish.resolve();
    const result = await checking;

    assert.ok(withdrawn.ok);
    assert.equal(result.ok, false);
    const retained = await fx.ports.store.read();
    assert.ok(retained.ok);
    assert.equal(retained.value.feedback.length, 0);
  });
});

test("a record for another version is rejected before it can poison later Board reads", async () =>
  withUse(undefined, async (fx, useId, boardRoot) => {
    const feedback = improvementFeedbackFixture({ useId, executionId, versionId: "another-version" });
    const saved = await commitWorkflowImprovementRecord(boardRoot, { type: "workflow_improvement_feedback",
      schemaVersion: 1, feedback }, new Date(fx.options.now()).toISOString());

    assert.equal(saved.ok, false);
    const view = await fx.ports.store.read();
    assert.ok(view.ok);
    assert.equal(view.value.feedback.length, 0);
  }));

test("routine exposures cannot flush the last operator and checker counterexamples from a bounded projection", () => {
  const correction = improvementFeedbackFixture({ feedbackId: "user:correction", quality: "unknown",
    userAssessment: { judgment: "harmed", evidenceRef: "choice:correction" } });
  const failure = improvementFeedbackFixture({ feedbackId: "host:failed", executionId: "checked:1", useId: "use:failed", quality: "failed" });
  const recent = Array.from({ length: 20 }, (_, index) => improvementFeedbackFixture({
    feedbackId: `report:${index}`, executionId: `execution:${index}`, useId: `use:report:${index}`, quality: "unknown",
  }));
  const projected = projectWorkflowImprovementFeedback([correction, failure, ...recent]);
  assert.ok(projected.ok);
  assert.equal(projected.value.length, 16);
  assert.equal(projected.value[0]?.kind, "user_correction");
  assert.equal(projected.value[0]?.sourceVersionId, workflowImprovementRecordId({
    type: "workflow_improvement_feedback", schemaVersion: 1, feedback: correction,
  }));
  assert.equal(projected.value[1]?.kind, "quality_failure");
  assert.equal(projected.value.at(-1)?.ref, "report:19");
});

test("a long post-adoption check sees the full execution while the automatic report explains omitted refs", async () => {
  const observed: string[] = [];
  await withUse(async input => {
    observed.push(...input.receipts.map(item => item.ref));
    return { ok: true, value: { quality: "unknown" } };
  }, async (fx, useId) => {
    const receipts = Array.from({ length: 40 }, (_, i) => ({ ...receipt, ref: `actual:${i}`, toolCallId: `search:${i}`, sequence: 101 + i }));
    fx.state.snapshot = { ...fx.state.snapshot, receipts, pendingHooks: [{ executionId, useId, operation: "feedback", toolCallId: "auto" }] };
    const result = resultRecord(await fx.runtime.feedback("auto", { useId, exposure: "reported_used", followedStepIds: [],
      explanation: "The complete execution window remains available to the host." }));

    assert.deepEqual(observed, receipts.map(item => item.ref));
    assert.ok(record(result.feedback));
    assert.equal(result.feedback.evidenceCount, 24);
    assert.equal(result.feedback.omittedEvidenceCount, 16);
    const view = await fx.ports.store.read();
    assert.ok(view.ok);
    assert.deepEqual(view.value.feedback[0]?.evidenceRefs, observed.slice(-24));
  });
});

test("a later independent verdict can resolve an unknown model report only for the same real execution", async () => {
  await withUse(undefined, async (fx, useId, boardRoot) => {
    resultRecord(await fx.runtime.feedback("original", report(useId)));
    const view = await fx.ports.store.read();
    assert.ok(view.ok);
    const original = view.value.feedback[0]!;
    assert.equal(original.quality, "unknown");
    const complete = (executionId: string) => commitWorkflowImprovementRecord(boardRoot, {
      type: "workflow_improvement_feedback", schemaVersion: 1, feedback: { ...original, executionId,
        feedbackId: "independent:" + executionId, quality: "failed", explanation: "The actual result failed the external contract." },
    }, new Date(fx.options.now()).toISOString());

    assert.equal((await complete("session:contract/other")).ok, false);
    assert.ok((await complete(original.executionId)).ok);
    const next = resultRecord(await fx.runtime.context("next", { task: fx.fixture.opportunity.task, boundary: "before search" }));
    assert.equal(next.status, "not_applicable");
    const after = await fx.ports.store.read();
    assert.ok(after.ok);
    assert.equal(after.value.feedback.length, 2);
    assert.deepEqual(after.value.feedback[0], original);
  });
});
