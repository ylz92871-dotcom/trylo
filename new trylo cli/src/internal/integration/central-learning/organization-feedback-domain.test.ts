import assert from "node:assert/strict";
import test from "node:test";
import { buildOrganizationRecord, isOrganizationRecord, readOrganizationRecords, type OrganizationDecision } from "../../learning/central/organization/index.js";
import { isCentralRuntimeMaterial } from "../../learning/central/runtime/validation.js";
import { canonicalJson } from "../../learning/control/hash.js";
import type { JsonObject } from "../../protocol/envelope.js";
import { indexOrganizationDomainRows, projectOrganizationDomainRows } from "./organization-feedback-domain.js";
import { createOrganizationFeedbackMaterial, readOrganizationFeedbackMaterial } from "./organization-feedback-material.js";

const scope = "workspace:tool-feedback", versionId = "version:batch", sessionId = "session:batch";
const decision: OrganizationDecision = {
  kind: "decision", decisionRef: "decision:batch", purposeRef: "purpose:batch", experienceUse: null,
  context: { purpose: "Validate the final report", conditionKeys: [], known: [], residual: [] },
  program: { programRef: "program:batch", depth: "bounded", timing: "now" },
  expectation: { change: "Preserve rejected entries across batches", uncertainties: [] },
  alternatives: [], issueRefs: ["issue:batch"], stageRefs: [], sourceRefs: [versionId],
};

function invocation(useId: string, overrides: JsonObject = {}): JsonObject {
  return { kind: "tool_invocation", factRef: useId, payloadJson: canonicalJson({
    useId, versionId, sessionId, scope, workspaceId: scope, contentHash: "a".repeat(64), execution: "returned", quality: "unverified", ...overrides,
  }) };
}

function assessment(useIds: readonly string[], overrides: JsonObject = {}): JsonObject {
  return { kind: "tool_task_assessment", factRef: "tool-feedback:receipt", revisionRef: "tool-history:receipt", payloadJson: canonicalJson({
    schemaVersion: 1, feedbackId: "receipt", taskId: "task:batch", sessionId, versionId, useIds, evidenceRefs: ["check:report"],
    source: "verifier", outcome: "partial", attribution: "unknown", situation: "Batch export",
    summary: "One rejected entry lost whitespace.", recommendation: "change_usage", ...overrides,
  }) };
}

const frame = (records: JsonObject[]) => ({ sourceRef: "frame:batch", sourceRefs: [versionId], records });
const outcomes = (records: JsonObject[]) => indexOrganizationDomainRows(frame(records)).filter(row => row.feedback.result.kind === "outcome");

test("one task verdict survives organization replay once, without choosing one call to represent a batch", () => {
  for (const count of [1, 2, 4, 32]) {
    const useIds = Array.from({ length: count }, (_, index) => "use:" + index);
    const uses = useIds.map(id => invocation(id));
    const receipt = assessment(useIds);
    const reversed = [...uses].reverse();
    const rows = indexOrganizationDomainRows(frame([receipt, ...reversed, receipt, uses[0]!]));
    const feedback = rows.map(row => ({ ...row.feedback, decisionRef: decision.decisionRef }));
    assert.equal(feedback.filter(item => item.result.kind === "adoption").length, count);
    assert.equal(feedback.filter(item => item.result.kind === "outcome").length, 1, "one verdict for " + count + " calls");

    const facts = [decision, ...feedback].map((value, index) => {
      assert.ok(isOrganizationRecord(value));
      return { ...buildOrganizationRecord(scope, value), sequence: index + 1 };
    });
    const replay = readOrganizationRecords(facts, scope, facts.length);
    const results = replay.feedback.filter(row => row.value.result.kind === "outcome");
    assert.equal(results.length, 1);
    const { factId, value } = results[0]!;
    const material = createOrganizationFeedbackMaterial(scope, factId, value);
    assert.ok(isCentralRuntimeMaterial(material));
    assert.deepEqual(readOrganizationFeedbackMaterial(material, scope), { factId, value });

    const { result, sourceRefs } = value;
    assert.equal(result.kind, "outcome");
    assert.equal(result.state, count === 1 ? "observed" : "unknown");
    assert.equal(result.exposureRef, count === 1 ? useIds[0] : null);
    assert.equal(result.attribution, "unknown");
    assert.match(result.summary, /partial/);
    assert.match(result.summary, /check:report/);
    assert.match(result.summary, /task:batch/);
    for (const ref of ["tool-feedback:receipt", versionId, ...useIds]) assert.ok(sourceRefs.includes(ref));
    assert.deepEqual(outcomes([receipt, ...uses]), outcomes([...reversed, receipt, receipt]));
  }
});

test("a multi-call assessment needs the complete, distinct, related set of uses of the same tool version", () => {
  const first = invocation("use:1"), second = invocation("use:2"), receipt = assessment(["use:1", "use:2"]);
  for (const missing of [[], [invocation("use:2", { versionId: "version:other" })],
    [invocation("use:2", { sessionId: "session:other" })], [invocation("use:2", { workspaceId: "workspace:other" })],
    [invocation("use:2", { contentHash: "e".repeat(64) })]]) {
    assert.equal(outcomes([first, ...missing, receipt]).length, 0);
  }
  assert.equal(outcomes([first, second, assessment(["use:1", "use:1"])]).length, 0);
  assert.equal(outcomes([first, second, assessment(["use:1", ""])]).length, 0);
  const original = frame([first, second, receipt, receipt]);
  const related = (refs: string[]) => projectOrganizationDomainRows(decision.decisionRef, original, refs)
    .filter(row => row.result.kind === "outcome");
  assert.equal(related(["use:1"]).length, 0);
  assert.equal(related(["use:1", "use:2"]).length, 1);
});

test("oversized assessment retains the task verdict, exact call references and a locator for the full source", () => {
  const useIds = Array.from({ length: 32 }, (_, index) => "use:" + index + ":" + "x".repeat(140));
  const rows = outcomes([...useIds.map(id => invocation(id)), assessment(useIds, { outcome: "unsolved" })]);
  assert.equal(rows.length, 1);
  const { feedback } = rows[0]!;
  assert.ok(isOrganizationRecord(feedback));
  assert.equal(feedback.result.kind, "outcome");
  assert.match(feedback.result.summary, /original_body_must_be_read_by_ref/);
  assert.match(feedback.result.summary, /unsolved/);
  assert.match(feedback.result.summary, /tool-feedback:receipt/);
  assert.ok(useIds.every(id => feedback.sourceRefs.includes(id)));
});
