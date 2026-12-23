import assert from "node:assert/strict";
import test from "node:test";
import { parseWorkflowImprovementProposal } from "../improvement/parse.js";
import type { WorkflowImprovement, WorkflowImprovementResearchInput } from "../improvement/contracts.js";
import { searchImprovementFixture } from "../testing/improvement-fixtures.js";
import { workflowImprovementPrompt } from "./improvement-prompt.js";
import { workflowResearchPrompt } from "./research-model.js";

function material(): WorkflowImprovementResearchInput {
  const { opportunity, evidence } = searchImprovementFixture();
  return { opportunity, evidence, feedback: [], observations: [] };
}

function readInput() {
  const input = material();
  const evidenceRefs = input.evidence.map(item => item.ref);
  return { ...input, observations: [{ kind: "material_read" as const, evidenceRefs }] };
}

function documentExamples(instruction: string) {
  return instruction.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line));
}

test("navigation can fit a grant without funding a schema that has no exposed sources", () => {
  const initial = workflowResearchPrompt(material(), 32000);
  assert.ok(initial.ok);
  const examples = documentExamples(initial.value.instruction);
  assert.ok(examples.some(item => item.kind === "read_material"));
  assert.ok(examples.some(item => item.kind === "wait_for_evidence"));
  assert.ok(examples.some(item => item.kind === "stop"));
  assert.ok(!examples.some(item => item.kind === "propose" || item.kind === "record_finding"));
  assert.doesNotMatch(initial.value.instruction, /procedurePatch|onFailure|qualityInvariants/);
  assert.deepEqual(initial.value.visibleEvidenceRefs, []);
  const tight = workflowResearchPrompt(material(), 8192);
  assert.ok(tight.ok);
  assert.deepEqual(tight.value.materialRefs, initial.value.materialRefs);
  assert.ok(tight.value.reservedInput + tight.value.maxOutputTokens <= 8192);
});

test("full research shows one valid proposal envelope with all required step fields, direct calls only the body", () => {
  const input = readInput();
  const current = workflowResearchPrompt(input, 32000);
  assert.ok(current.ok);
  const examples = documentExamples(current.value.instruction);
  assert.ok(examples.some(item => item.kind === "record_finding"));
  const proposals = examples.filter(item => item.kind === "propose");
  assert.equal(proposals.length, 1);
  assert.deepEqual(Object.keys(proposals[0]).sort(), ["kind", "proposal"]);
  assert.ok(parseWorkflowImprovementProposal(proposals[0].proposal).ok);
  assert.ok(!examples.some(item => item.procedure || item.abstain));
  const direct = workflowImprovementPrompt(input, 32000);
  assert.ok(direct.ok);
  const directExamples = documentExamples(direct.value.instruction);
  assert.deepEqual(directExamples.find(item => item.procedure), proposals[0].proposal);
  assert.ok(!directExamples.some(item => item.kind === "propose"));
});

test("read local work shows a patch envelope and keeps the parent steps outside the editable scope", () => {
  const input = readInput(), source = searchImprovementFixture();
  const parent: WorkflowImprovement = { ...source, schemaVersion: 1, type: "workflow_improvement", claim: "proposed_improvement" };
  const patch = workflowResearchPrompt({ ...input, parent,
    opportunity: { ...input.opportunity, affectedStepIds: ["scoped-search"] } }, 32000);
  assert.ok(patch.ok);
  const examples = documentExamples(patch.value.instruction);
  const proposal = examples.find(item => item.kind === "propose")?.proposal;
  assert.ok(Array.isArray(proposal?.procedurePatch?.operations));
  assert.equal(proposal.procedure, undefined);
  const body = JSON.parse(patch.value.prompt).currentMaterial;
  assert.equal(body.parent.procedure.steps, undefined);
  assert.deepEqual(body.parent.procedure.qualityInvariants, parent.proposal.procedure.qualityInvariants);
});

test("a failed proposal identifies the missing check or recovery field without echoing the proposal", () => {
  const { proposal } = searchImprovementFixture();
  for (const field of ["verify", "onFailure"]) {
    const second = { ...proposal.procedure.steps[1]!, action: "untrusted user data", [field]: undefined };
    const result = parseWorkflowImprovementProposal({ ...proposal,
      procedure: { ...proposal.procedure, steps: [proposal.procedure.steps[0], second] } });
    assert.equal(result.ok, false);
    if (result.ok) continue;

    assert.equal(result.code, "invalid_workflow_improvement");
    assert.match(result.message, /step 2\b/);
    assert.ok(result.message.includes(field));
    assert.ok(!result.message.includes("untrusted user data"));
  }
});
