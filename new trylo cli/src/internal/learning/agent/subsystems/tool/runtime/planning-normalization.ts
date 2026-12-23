import type { BoardState } from "../../../../control/state.js";
import { contentHashOf } from "../../../../control/hash.js";
import type { ToolLearningContext } from "../domain/evolution/learning-plan.js";
import { keysAre, recordOf } from "../domain/evolution/parse.js";
import { toolLearningParentFromBoard } from "./learning-parent.js";
import { pipelineFailure } from "./pipeline-assets.js";

/** Bind model-facing requests to the current job and resolve exact offered parent source. */
export function normalizeToolPlanningDecision(raw: unknown, context: ToolLearningContext, state: BoardState) {
  if (!recordOf(raw) || !recordOf(raw.request)
    || (raw.action !== "create" && raw.action !== "improve" && raw.action !== "compose")) return { ok: true as const, value: raw };

  const { scope, capability } = context.plan;
  if (Object.hasOwn(raw.request, "scope") && raw.request.scope !== scope) {
    return pipelineFailure("planning_request_scope_mismatch", "request.scope must match the selected job scope. Omit the field to use the job scope.");
  }
  if (Object.hasOwn(raw.request, "capability") && raw.request.capability !== capability) {
    return pipelineFailure("planning_request_capability_mismatch", "request.capability must match the selected job capability. Omit the field to use the job capability.");
  }

  const request = { ...raw.request, scope, capability };
  const prior = raw.request.prior;
  if (raw.action !== "improve" || !recordOf(prior)) return { ok: true as const, value: { ...raw, request } };

  if (!keysAre(prior, ["versionId"], ["source", "sourceHash"]) || typeof prior.versionId !== "string") return pipelineFailure("planning_parent_mismatch", "improvement requires an exact archived parent reference");

  const offered = context.priorVersions.find(item => item.versionId === prior.versionId);
  if (offered === undefined) return pipelineFailure("planning_parent_mismatch", "the selected parent was not offered in this planning context");

  const selected = toolLearningParentFromBoard(state, prior.versionId);
  if (!selected.ok) return selected;

  if (selected.parent.kind !== "generated" || selected.parent.versionId !== prior.versionId || selected.parent.scope !== context.plan.scope) return pipelineFailure("planning_parent_mismatch", "only the exact readable generated parent can supply source");

  const source = selected.parent.artifact.candidate.source, sourceHash = contentHashOf(source);
  const offeredHash = offered.sourceHash ?? (offered.source === undefined ? undefined : contentHashOf(offered.source));
  if (offeredHash !== sourceHash || (prior.sourceHash !== undefined && prior.sourceHash !== sourceHash)
    || (prior.source !== undefined && prior.source !== source)) return pipelineFailure("planning_parent_mismatch", "a supplied source/hash or offered immutable parent no longer matches");

  return { ok: true as const, value: { ...raw, request: { ...request, prior: { versionId: prior.versionId, source } } } };
}
