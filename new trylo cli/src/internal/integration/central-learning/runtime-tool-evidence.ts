import type { CentralRuntimeWorkResult } from "../../learning/central/runtime/contracts.js";
import type { ToolEvidenceRequestView as RequestView } from "../../learning/agent/subsystems/tool/domain/evolution/learning-plan.js";
import { CENTRAL_RUNTIME_LIMITS, isCentralRuntimeReferences } from "../../learning/central/runtime/validation.js";
import type { FocusedLearningDispatch } from "../../learning/control/focused-learning-port.js";
import { canonicalJson } from "../../learning/control/hash.js";
import { fields, hasOnlyUnicodeScalars } from "../../validation/json-shape.js";
import { isContentValueCredentialSafe } from "../learning-content/content-confidentiality-leaf.js";
import { projectContentSourceText } from "../learning-content/sources/source-text-view.js";

type NativeRequest = { readonly resultRef: string; readonly neededEvidence: readonly string[] };

/** Only the planner's questions can cross the boundary. Never export the plan,
 * input, rationale or an implicit instruction to run a tool. */
export function projectToolEvidenceRequest(request: NativeRequest, scope: string, secrets: readonly string[]): RequestView {
  const summary = { resultRef: request.resultRef, count: request.neededEvidence.length };
  const neededEvidence: string[] = [];
  let changed = false;

  for (const text of request.neededEvidence) {
    if (!hasOnlyUnicodeScalars(text)) return { ...summary, disclosure: "omitted_unsafe" };
    const view = projectContentSourceText({ ref: request.resultRef, runId: request.resultRef, sequence: 0,
      scope, origin: "model_proposal", text }, secrets);
    if (!isContentValueCredentialSafe(view.record.text, secrets)) return { ...summary, disclosure: "omitted_unsafe" };
    changed ||= view.changed;
    neededEvidence.push(view.record.text);
  }

  return { ...summary, disclosure: changed ? "redacted" : "complete", neededEvidence };
}

const unknown = { goalCompletion: "unknown", economicGain: "unknown" };
const reason = "tool_more_evidence_required";
const omitted = (request: Pick<RequestView, "resultRef" | "count">) =>
  ({ resultRef: request.resultRef, count: request.count, disclosure: "omitted_capacity" as const });

export function toolEvidenceResult(request: RequestView, refs: readonly string[]): CentralRuntimeWorkResult {
  const resultRefs = [...new Set([...refs, request.resultRef])];
  const receipt = (toolEvidenceRequest: RequestView) => canonicalJson({ reason, ...unknown, toolEvidenceRequest,
    interpretation: "planner_questions_not_verified_facts_or_action_authority" });
  const full = receipt(request);

  return { outcome: "unknown", resultRefs: isCentralRuntimeReferences(resultRefs) ? resultRefs : refs,
    publicResult: full.length <= CENTRAL_RUNTIME_LIMITS.textChars ? full : receipt(omitted(request)) };
}

/** The first delivery also carries the original dispatch. Account for both
 * layers after JSON escaping, keeping the dispatch and request identity intact. */
export function wrapAgentDispatch(recovered: CentralRuntimeWorkResult, originalDispatch: FocusedLearningDispatch): CentralRuntimeWorkResult {
  const stage: unknown = JSON.parse(recovered.publicResult);
  const pack = (originalStageResult: unknown) => canonicalJson({ originalStageResult, originalDispatch, ...unknown });
  const full = pack(stage);
  if (full.length <= CENTRAL_RUNTIME_LIMITS.textChars || !fields(stage, ["reason", "goalCompletion", "economicGain", "toolEvidenceRequest",
    "interpretation"]) || stage.reason !== reason) return { ...recovered, publicResult: full };

  const request = stage.toolEvidenceRequest;
  if (!fields(request, ["resultRef", "count", "disclosure", "neededEvidence"]) || typeof request.resultRef !== "string"
    || typeof request.count !== "number") return { ...recovered, publicResult: full };

  return { ...recovered, publicResult: pack({ ...stage, toolEvidenceRequest: omitted({ resultRef: request.resultRef, count: request.count }) }) };
}
