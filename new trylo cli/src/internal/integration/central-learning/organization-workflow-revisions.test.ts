import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject } from "../../protocol/envelope.js";
import { indexOrganizationDomainRows, projectOrganizationDomainRows } from "./organization-feedback-domain.js";

function opinion(feedbackId: string, judgment: string, extra: JsonObject = {}): JsonObject {
  return { kind: "workflow_feedback", versionId: "version:A", useId: "use:A", executionId: "execution:A",
    feedbackId, recordRef: "record:" + feedbackId, quality: "unknown", exposure: "reported_used",
    evidenceRefs: ["tool:completed"], followedStepIds: [], processEvidence: { kind: "unverified" },
    userAssessment: { judgment, evidenceRef: feedbackId }, ...extra };
}

function corrections(records: JsonObject[]) {
  const frame = { sourceRef: "frame:operator", sourceRefs: ["version:A"], records };
  const related = ["version:A", "version:B"];
  const direct = projectOrganizationDomainRows("decision:operator", frame, related).filter(item => item.result.kind === "correction");
  const indexed = indexOrganizationDomainRows(frame).map(item => item.feedback).filter(item => item.result.kind === "correction");
  assert.deepEqual(indexed.map(row => row.unitRef), direct.map(row => row.unitRef));
  return direct;
}

test("operator revisions follow arrival for one workflow execution, independently of other versions and uses", () => {
  const first = opinion("user:z", "helped"), second = opinion("user:b", "harmed"), final = opinion("user:a", "neutral");
  const others = [opinion("user:version", "helped", { versionId: "version:B" }),
    opinion("user:execution", "helped", { executionId: "execution:B" }), opinion("user:use", "helped", { useId: "use:B" })];
  const anchor = corrections([first])[0]!;
  const active = corrections([first, ...others, second, final]);
  assert.equal(active.length, 4);
  assert.equal(new Set(active.map(row => row.unitRef)).size, 4);
  const updated = active.find(row => row.unitRef === anchor.unitRef)!;
  assert.ok(updated.result.kind === "correction" && updated.result.statement.includes("neutral"));
  assert.ok(updated.sourceRefs.includes("user:a") && !updated.sourceRefs.includes("user:b") && !updated.sourceRefs.includes("user:z"));
});

test("standalone opinions never absorb combined evidence or legacy assessments lacking execution identity", () => {
  const separate = [opinion("user:passed", "helped", { quality: "passed" }),
    opinion("user:verified", "helped", { processEvidence: { kind: "verified" } }),
    opinion("user:legacy", "neutral", { executionId: "" }),
    opinion("user:steps", "helped", { followedStepIds: ["one"] })];
  assert.equal(corrections([...separate, opinion("user:new", "harmed")]).length, separate.length + 1);
});
