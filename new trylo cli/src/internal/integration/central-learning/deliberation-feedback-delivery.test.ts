import assert from "node:assert/strict";
import test from "node:test";
import { buildOrganizationRecord, readOrganizationRecords, type OrganizationDecision,
  type OrganizationFeedback } from "../../learning/central/organization/index.js";
import type { CentralDeliberationRequest, CentralLearningIntentDraft, CentralRuntimeMaterial } from "../../learning/central/runtime/contracts.js";
import { emptyCentralRuntimeState } from "../../learning/central/runtime/records.js";
import { canonicalJson, contentHashOf } from "../../learning/control/hash.js";
import { packCentralDeliberationContext } from "./deliberation-context.js";
import { CENTRAL_ACTION_TOOL_FORMAT, encodeCentralDeliberation } from "./deliberation-encoding.js";
import { indexOrganizationDomainRows } from "./organization-feedback-domain.js";
import { createOrganizationFeedbackMaterial, readOrganizationFeedbackMaterial } from "./organization-feedback-material.js";
import { organizationFeedbackViews } from "./organization-feedback-views.js";

const scope = "workspace:delivery", versionId = "version:invoice", sessionId = "session:invoice";
const useIds = Array.from({ length: 12 }, (_, index) => "use:invoice-" + index);
const receipt = "tool-feedback:invoice", decisionRef = "decision:invoice";

function materials(outcome: "solved" | "unsolved", source = "verifier") {
  const uses = useIds.map(useId => ({ kind: "tool_invocation", factRef: useId, payloadJson: canonicalJson({
    useId, versionId, sessionId, workspaceId: scope, scope, contentHash: "a".repeat(64), execution: "returned", quality: "unverified" }) }));
  const assessment = { kind: "tool_task_assessment", factRef: receipt, revisionRef: receipt, payloadJson: canonicalJson({
    schemaVersion: 1, feedbackId: "invoice", taskId: "task:invoice", sessionId, versionId, useIds, evidenceRefs: ["check:invoice"],
    source, outcome, attribution: "unknown", situation: "Export all invoices", summary: "The verifier checked the final export.",
    recommendation: "unknown" }) };
  const rows = indexOrganizationDomainRows({ sourceRef: "frame:invoice", sourceRefs: [versionId], records: [...uses, assessment] }, { scope });
  const decision: OrganizationDecision = { kind: "decision", decisionRef, purposeRef: "intent:invoice", experienceUse: null,
    context: { purpose: "Export invoices", conditionKeys: [], known: [], residual: [] },
    program: { programRef: "program:export", depth: "bounded", timing: "now" },
    expectation: { change: "Keep all invoice rows", uncertainties: [] },
    alternatives: [], issueRefs: ["issue:export"], stageRefs: [], sourceRefs: [versionId] };
  const facts = [decision, ...rows.map(row => ({ ...row.feedback, decisionRef }))].map((value, index) =>
    ({ ...buildOrganizationRecord(scope, value), sequence: index + 1 }));
  const { feedback } = readOrganizationRecords(facts, scope, facts.length);
  assert.equal(feedback.filter(row => row.value.result.kind === "adoption").length, useIds.length);
  const inputs = organizationFeedbackViews(scope, feedback.map(row => ({ row, relation: "related_background" })));
  const verdict = inputs.find(row => readOrganizationFeedbackMaterial(row, scope)?.value.result.kind === "outcome");
  assert.ok(verdict);
  return { inputs, verdict };
}

const connection = canonicalJson({ role: "actual_provider_connection_not_business_evidence", scope,
  providerId: "provider:original", model: "model:changed", providerConnectionRef: "connection:changed" });
const required: CentralRuntimeMaterial = { ref: "central-runtime-constraint:" + contentHashOf(connection),
  kind: "source", text: connection, sourceRefs: [] };

function request(organization: readonly CentralRuntimeMaterial[], sourceRefs: readonly string[],
  intents: readonly CentralLearningIntentDraft[] = []): CentralDeliberationRequest {
  const budgetId = "budget:delivery";
  return { schemaVersion: 1, scope, budgetId, boardSequence: 1, configuration: { schemaVersion: 1,
    configurationRef: "config:delivery", authorizationRef: "auth:delivery",
    allowance: { schemaVersion: 2, unit: "total_model_tokens", maxTokens: 100000, maxCalls: 4, maxSteps: 4, maxPromptChars: 100000 } },
    resources: { boardSequence: 1, budgetId, limits: { tokens: 100000, calls: 4, steps: 4 },
      occupied: { tokens: 0, calls: 0, steps: 0 }, available: { tokens: 100000, calls: 4, steps: 4 }, status: "available", holdReason: null },
    stateRef: "state:delivery", state: { ...emptyCentralRuntimeState(scope), intents }, opportunities: [], organization,
    materials: [required], operation: { kind: "think", operationId: "operation:delivery", purpose: "Review the invoice export",
      expectedChange: "Decide whether the export needs investigation", sourceRefs: [required.ref, ...sourceRefs] } };
}

const wire = (input: CentralDeliberationRequest) => encodeCentralDeliberation(input, CENTRAL_ACTION_TOOL_FORMAT).wire;
const size = (input: CentralDeliberationRequest) => canonicalJson(wire(input)).length;
const pack = (input: CentralDeliberationRequest, capacity: number) => packCentralDeliberationContext(input, value => size(value) <= capacity);

// The selector sees only the provider input. Exposure counts and navigation do not answer the task question.
function select(input: CentralDeliberationRequest) {
  const message = wire(input).messages.find(row => row.role === "user");
  assert.ok(typeof message?.content === "string");
  for (const material of JSON.parse(message.content).materials) {
    if (material.delivery !== "body" || material.kind !== "organization") continue;
    const feedback = JSON.parse(material.text).value;
    if (feedback?.result?.kind !== "outcome") continue;
    const verdict = JSON.parse(JSON.parse(feedback.result.summary).original.payloadJson);
    if (verdict.source === "verifier" && verdict.outcome === "solved") return "retain";
    if (verdict.source === "verifier" && verdict.outcome === "unsolved") return "investigate";
  }
  return "wait";
}

const intent: CentralLearningIntentDraft = { intentId: "intent:invoice", subject: { plane: "agent", domain: "tool", issueId: "issue:export" },
  goal: "Export invoices", rationale: "Some rows have been dropped.", conditions: [], knowledge: [], residual: ["Verify all batches."],
  commitment: { purpose: "Inspect invoices", assumptions: [], reconsiderWhen: ["The final check arrives."] },
  revisionReason: "Use the check", sourceRefs: [versionId], continuation: { kind: "open" } };

test("one external verdict can change the next serialized choice despite many calls and a fixed wire allowance", t => {
  const variants = [materials("solved"), materials("unsolved")];
  const capacity = Math.max(...variants.map(row => size(request([row.verdict], [receipt]))));
  const choices = variants.map(({ inputs, verdict }) => {
    const original = request(inputs, [receipt]);
    const result = pack(original, capacity);
    const choice = select(result);
    t.diagnostic(JSON.stringify({ calls: useIds.length, capacity, delivered: size(result), selection: choice,
      verdict: result.organization.some(item => item.ref === verdict.ref) }));
    assert.ok(size(result) <= capacity);
    assert.deepEqual(result.materials, [required]);
    assert.equal(select(pack(result, capacity)), choice);
    return choice;
  });
  assert.deepEqual(choices, ["retain", "investigate"]);
});

test("only a live purpose's exact source gives the independent assessment early space", () => {
  const { inputs, verdict } = materials("unsolved");
  const active = request(inputs, [], [intent]);
  const capacity = size({ ...active, organization: [verdict] });
  const canSee = (input: CentralDeliberationRequest) => {
    const packed = pack(input, capacity);
    return [...packed.organization, ...packed.materials].some(item => item.ref === verdict.ref);
  };
  assert.equal(canSee(request(inputs, [], [{ ...intent, sourceRefs: ["version:other"] }])), false);
  assert.equal(canSee(request(inputs, [], [{ ...intent, continuation: { kind: "ended", goalState: "withdrawn", reason: "Scope ended" } }])), false);

  const self = materials("unsolved", "model");
  assert.ok(!pack({ ...active, organization: self.inputs }, capacity).organization.some(item => item.ref === self.verdict.ref));
  assert.equal(canSee({ ...active, organization: [], state: { ...active.state, materials: inputs } }), false);
  const old = readOrganizationFeedbackMaterial(verdict, scope)!;
  const replacement: OrganizationFeedback = { ...old.value, supersedes: old.factId,
    result: { kind: "outcome", state: "pending", exposureRef: null, attribution: "unknown", summary: "The check was retracted." } };
  const revised = createOrganizationFeedbackMaterial(scope, buildOrganizationRecord(scope, replacement).id, replacement);
  assert.equal(canSee({ ...active, organization: [...inputs, revised] }), false);
  assert.equal(canSee(active), true);
});

test("a live correction keeps its body and an oversized result does not displace mandatory conditions", () => {
  const { inputs, verdict } = materials("unsolved");
  const correction: OrganizationFeedback = { kind: "feedback", decisionRef, unitRef: "unit:correction", supersedes: null,
    sourceRefs: ["revision:invoice"], result: { kind: "correction", statement: "Preserve leading zeros.", conditions: "Invoice IDs" } };
  const body = createOrganizationFeedbackMaterial(scope, buildOrganizationRecord(scope, correction).id, correction);
  const input = request([...inputs, body], [receipt, "revision:invoice"]);
  const capacity = size({ ...input, organization: [body] });
  assert.ok(capacity < size({ ...input, organization: [verdict] }));
  const result = pack(input, capacity);
  assert.deepEqual(result.materials, [required]);
  assert.deepEqual(result.organization, [body]);
});
