import assert from "node:assert/strict";
import { test } from "node:test";
import { buildContentPacket } from "./material.js";
import { compileContentProcess, prepareResidualReview } from "./process.js";

test("knowledge survives review without inventing an application or a prior question", () => {
  const record = { ref: "note", runId: "run", sequence: 1, scope: "project", origin: "user_statement" as const,
    text: "Group by arrival day. Which time zone applies?" };
  const packet = buildContentPacket({ scope: record.scope, domain: "prompt", boardSequence: 1,
    records: [record], requirements: [], answers: [], materials: [] });
  assert.ok(packet.ok);
  const citations = [{ evidenceRef: record.ref, quote: record.text }];
  const knowledge = [{ id: "rule", statement: "Group by arrival day.", conditions: "This project", citations }];
  const relation = { id: "zone", question: "Which time zone applies?", whenRelevant: "Near midnight",
    expectedChange: "Daily grouping can change.", citations };
  const applied = JSON.stringify({ schemaVersion: 1, knowledge, applications: [], relations: [relation], preparations: [] });
  const review = prepareResidualReview(packet.value, applied, 10000);
  assert.ok(review.ok);
  assert.match(review.value.instruction, /applicationIds[^。\n]*applied\.applications\[\]\.id/);
  assert.match(review.value.instruction, /applicationIds=\[\]/);
  assert.match(review.value.instruction, /comparisons=\[\]/);

  const compile = (disposition: string, applicationIds: string[]) => compileContentProcess(packet.value, applied,
    JSON.stringify({ schemaVersion: 1, assessments: [{ relationId: relation.id, disposition, applicationIds,
      reason: "No zone was supplied." }], comparisons: [], selectedRelationId: null,
      recommendation: { kind: "continue", reason: "Request the zone.", citations } }));
  const result = compile("residual", []);
  assert.ok(result.ok);
  assert.deepEqual(result.value.applied.knowledge, knowledge);
  assert.deepEqual(result.value.remaining, [relation]);
  for (const ids of [[], ["rule"], [record.ref]]) {
    assert.deepEqual(compile("answered", ids), { ok: false, reason: "content_reference_invalid" });
  }
});
