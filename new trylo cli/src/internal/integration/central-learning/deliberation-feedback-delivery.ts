import { decodeToolTaskFeedback, toolFeedbackIsExternal } from "../../learning/agent/subsystems/tool/domain/evolution/task-feedback.js";
import type { OrganizationFeedback } from "../../learning/central/organization/contracts.js";
import type { CentralDeliberationRequest, CentralRuntimeMaterial } from "../../learning/central/runtime/contracts.js";
import { recordOf } from "../../tooling/contract/json-value.js";
import { readOrganizationFeedbackMaterial } from "./organization-feedback-material.js";

/** An observed claim can still be a self-report. Only a full, source-bound
 * external assessment merits an early fit attempt. No prose or preview is parsed as a verdict. */
function externalTaskAssessment(value: OrganizationFeedback): boolean {
  const { result, sourceRefs } = value;
  if (result.kind !== "outcome" || result.state === "pending") return false;

  let payload: unknown;
  try {
    const report: unknown = JSON.parse(result.summary);
    if (!recordOf(report) || report.sourceKind !== "tool_task_assessment" || !recordOf(report.original)) return false;
    const row = report.original;
    if (row.kind !== report.sourceKind || typeof row.payloadJson !== "string" || typeof row.factRef !== "string"
      || row.factRef !== report.sourceFactRef || !sourceRefs.includes(row.factRef)) return false;
    payload = JSON.parse(row.payloadJson);
  } catch {
    // Legacy prose or a redacted/partial body keeps its normal delivery path.
    return false;
  }

  const task = decodeToolTaskFeedback(payload);
  return task !== undefined && toolFeedbackIsExternal(task) && task.outcome !== "unknown"
    && sourceRefs.includes(task.versionId) && task.useIds.every(id => sourceRefs.includes(id))
    && result.exposureRef === (task.useIds.length === 1 ? task.useIds[0] : null);
}

/** Use the current organization refresh, never historical bodies in the working
 * set. A matching reference only changes packing order, not evidence or authority. */
export function relatedFeedbackBodies(request: CentralDeliberationRequest): readonly CentralRuntimeMaterial[] {
  const current = new Set(request.operation.sourceRefs);
  const active = new Set(request.state.intents.flatMap(intent => intent.continuation.kind === "ended" ? []
    : [...intent.sourceRefs, ...(intent.continuation.kind === "waiting" ? intent.continuation.wait.sourceRefs : [])]));
  const feedback = request.organization.flatMap(material => {
    const row = readOrganizationFeedbackMaterial(material, request.scope);
    return row === undefined ? [] : [{ ...row, material }];
  });
  const superseded = new Set(feedback.map(row => row.value.supersedes));
  const direct: CentralRuntimeMaterial[] = [], related: CentralRuntimeMaterial[] = [];

  for (const { factId, value, material } of feedback) {
    if (superseded.has(factId)) continue;
    const refs = [factId, material.ref, value.decisionRef, ...value.sourceRefs];
    const selected = refs.some(ref => current.has(ref));
    if (!selected && !refs.some(ref => active.has(ref))) continue;
    if (value.result.kind !== "correction" && !externalTaskAssessment(value)) continue;
    (selected ? direct : related).push(material);
  }

  return [...direct, ...related];
}
