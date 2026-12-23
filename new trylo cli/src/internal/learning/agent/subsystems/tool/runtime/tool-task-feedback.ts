import { createBoardReader, withBoardWriter } from "../../../../../adapters/learning-store/file-event-store.js";
import { contentHashOf } from "../../../../control/hash.js";
import type { BoardState } from "../../../../control/state.js";
import { decodeToolTaskFeedback, decodeToolTaskFeedbackArtifact, type ToolTaskFeedback, type ToolTaskFeedbackArtifact } from "../domain/evolution/task-feedback.js";
import { assetAvailable, pipelineFailure, savePipelineAsset, type PipelineFailure } from "./pipeline-assets.js";
import { assessToolTaskDelivery, type ToolTaskDelivery } from "../domain/evolution/task-delivery.js";
import type { ToolUseRecord } from "../domain/evolution/use.js";
import { toolProductionScope } from "../domain/evolution/production-plan.js";
import { productionFromBoard } from "./production-assets.js";
import { toolLearningFeedbackVersions } from "./learning-parent.js";

export { decodeToolTaskFeedback, toolUsageGuidance } from "../domain/evolution/task-feedback.js";
export { toolTaskFeedbackContext } from "../domain/evolution/feedback-evidence.js";
export type { ToolTaskFeedback, ToolTaskMetrics } from "../domain/evolution/task-feedback.js";

export { jsonDeliveryRequirement, type ToolTaskDelivery } from "../domain/evolution/task-delivery.js";

export type ToolFeedbackEntry = { readonly feedbackVersionId: string; readonly feedback: ToolTaskFeedback };

/** A separate assessment linked to immutable execution facts, using the existing Board writer. */
export async function recordToolTaskFeedback(boardRoot: string, raw: unknown, issuedAt: string) {
  const feedback = decodeToolTaskFeedback(raw);
  if (feedback === undefined) return pipelineFailure("invalid_tool_feedback", "feedback requires bounded task, version, use and evidence bindings");

  // Only the host delivery resolver may issue this verifier identity. An
  // explicit claim must not occupy the immutable receipt before the final turn.
  if (feedback.source === "verifier" && feedback.feedbackId.startsWith("delivery:")) {
    return pipelineFailure("invalid_tool_feedback", "delivery verifier IDs require the original host assessment");
  }

  return writeTaskFeedback(boardRoot, issuedAt, feedback.useIds, () => feedback);
}

type Production = Extract<ReturnType<typeof productionFromBoard>, { ok: true }>;

/** Reuse the writer's current pointer check at consultation. A historical
 * assessment remains true about its turn after the package is withdrawn. */
export function currentDeliveryVersion(state: BoardState, selected: Production, versionId: string) {
  const scope = toolProductionScope(selected.plan);
  const active = state.activations.find(item => item.assetKind === "tool_package" && item.scope === scope);
  return selected.lifecycle === "active" && active?.versionId === versionId && active.pointer === "active"
    && active.breaker?.open !== true && state.approvals.some(item => item.proposalId === selected.proposalId
      && item.action === "activate" && item.status === "granted");
}

/** Resolve the whole turn inside the existing writer. A late result may not
 * retarget a replacement, use a foreign workspace or revive a withdrawn tool. */
export function recordToolTaskDelivery(boardRoot: string, input: ToolTaskDelivery, issuedAt: string) {
  return writeTaskFeedback(boardRoot, issuedAt, input.useIds, (state, uses) => {
    const first = uses[0];
    if (first.workspaceId !== input.workspaceId || first.sessionId !== input.sessionId) {
      return pipelineFailure("tool_feedback_binding_mismatch", "delivery requires the original recorded uses");
    }

    const selected = productionFromBoard(state, first.versionId, input.workspaceId);
    if (!selected.ok) return selected;

    if (!currentDeliveryVersion(state, selected, first.versionId) || first.scope !== toolProductionScope(selected.plan)
      || first.contentHash !== contentHashOf(selected.plan)) {
      return pipelineFailure("tool_feedback_binding_mismatch", "production binding is no longer current");
    }

    return assessToolTaskDelivery(input, selected.plan, uses);
  });
}

type FeedbackResolver = (state: BoardState, uses: readonly [ToolUseRecord, ...ToolUseRecord[]]) => ToolTaskFeedback | PipelineFailure;

export function isToolFeedbackAsset(asset: BoardState["assets"][number]): boolean {
  return asset.kind === "workflow" && typeof asset.content === "object" && asset.content !== null
    && "type" in asset.content && asset.content.type === "tool_task_feedback";
}

/** Withdrawals remove advice, never the writer's one-delivery-per-call binding. */
function hasDeliveryForCall(state: BoardState, next: ToolTaskFeedback): boolean {
  return state.assets.some(asset => {
    if (!isToolFeedbackAsset(asset)) return false;
    const prior = decodeToolTaskFeedbackArtifact(asset.content)?.feedback;
    return prior?.source === "verifier" && prior.feedbackId.startsWith("delivery:") && prior.versionId === next.versionId
      && prior.useIds.some(id => next.useIds.includes(id));
  });
}

async function writeTaskFeedback(boardRoot: string, issuedAt: string, useIds: readonly string[], resolve: FeedbackResolver) {
  const saved = await withBoardWriter(boardRoot, async store => {
    const loaded = await store.load();
    if (!loaded.ok) return pipelineFailure(loaded.reason, loaded.detail);

    const [use, ...others] = (loaded.state.toolUses ?? []).filter(item => useIds.includes(item.useId));
    if (use === undefined || others.length + 1 !== useIds.length || others.some(item => item.versionId !== use.versionId
      || item.sessionId !== use.sessionId || item.workspaceId !== use.workspaceId || item.scope !== use.scope || item.contentHash !== use.contentHash)) {
      return pipelineFailure("tool_feedback_binding_mismatch", "feedback requires all uses from one immutable version, workspace and session");
    }

    const feedback = resolve(loaded.state, [use, ...others]);
    if ("ok" in feedback) return feedback;
    if (feedback.versionId !== use.versionId || feedback.sessionId !== use.sessionId) {
      return pipelineFailure("tool_feedback_binding_mismatch", "feedback does not identify the recorded version and session");
    }

    const history = taskFeedbackFromBoard(loaded.state, feedback.versionId);
    if (!history.ok) return history;

    const previous = history.entries.find(item => item.feedback.feedbackId === feedback.feedbackId);
    if (previous !== undefined) return contentHashOf(previous.feedback) === contentHashOf(feedback)
      ? { ok: true as const, versionId: feedback.versionId, feedbackVersionId: previous.feedbackVersionId, duplicate: true }
      : pipelineFailure("tool_feedback_conflict", "feedback ID already binds a different assessment");

    if (feedback.source === "verifier" && feedback.feedbackId.startsWith("delivery:") && hasDeliveryForCall(loaded.state, feedback)) {
      return pipelineFailure("tool_feedback_conflict", "a delivery already assessed one of these calls");
    }

    const artifact: ToolTaskFeedbackArtifact = { type: "tool_task_feedback", schemaVersion: 1, scope: use.scope,
      contentHash: use.contentHash, occurredAt: issuedAt, feedback };
    if (decodeToolTaskFeedbackArtifact(artifact) === undefined) return pipelineFailure("invalid_tool_feedback", "feedback time or binding is invalid");

    const feedbackVersionId = `tool-feedback:${contentHashOf({ versionId: feedback.versionId, feedbackId: feedback.feedbackId }).slice(0, 40)}`;
    const result = await savePipelineAsset(store, { versionId: feedbackVersionId, kind: "workflow", content: artifact,
      scope: use.scope, source: feedback.source === "user" ? "user_explicit" : "inferred", issuedAt,
      observations: [...feedback.useIds, ...feedback.evidenceRefs] });

    return result.ok ? { ok: true as const, versionId: feedback.versionId, feedbackVersionId, duplicate: false } : result;
  });

  return "reason" in saved ? pipelineFailure(saved.reason, saved.detail) : saved;
}

export async function readToolTaskFeedback(boardRoot: string, versionId: string, workspaceId?: string) {
  const loaded = await createBoardReader(boardRoot).load();
  if (!loaded.ok) return pipelineFailure(loaded.reason, loaded.detail);
  const found = taskFeedbackFromBoard(loaded.state, versionId);
  if (!found.ok || workspaceId === undefined) return found;

  const scoped = selectWorkspaceFeedback(loaded.state, found, workspaceId);
  const hasLocalUse = loaded.state.toolUses?.some(use => use.versionId === versionId && use.workspaceId === workspaceId);
  if (scoped.entries.length === 0 && found.entries.length > 0 && !hasLocalUse) {
    return pipelineFailure("tool_feedback_workspace_mismatch", "task feedback belongs to another workspace");
  }

  return scoped;
}

/** Optional usage guidance starts empty when no feedback belongs to this workspace. */
export function taskFeedbackForWorkspace(state: BoardState, versionId: string, workspaceId?: string) {
  const found = taskFeedbackFromBoard(state, versionId);
  return !found.ok || workspaceId === undefined ? found : selectWorkspaceFeedback(state, found, workspaceId);
}

function selectWorkspaceFeedback(state: BoardState, found: Extract<ReturnType<typeof taskFeedbackFromBoard>, { readonly ok: true }>, workspaceId: string) {
  const ownUseIds = new Set((state.toolUses ?? []).filter(use => use.workspaceId === workspaceId).map(use => use.useId));
  const entries = found.entries.filter(entry => entry.feedback.useIds.every(id => ownUseIds.has(id)));
  return { ...found, entries, records: entries.map(entry => entry.feedback) };
}

/** Generated production interfaces share their candidate lineage. Npm interfaces
 * retain their exact production version, including any adapter and patches. */
export function taskFeedbackForCandidate(state: BoardState, versionId: string, workspaceId?: string) {
  const versions = toolLearningFeedbackVersions(state, versionId);
  const entries: ToolFeedbackEntry[] = [];

  for (const related of versions) {
    const found = taskFeedbackForWorkspace(state, related, workspaceId);
    if (!found.ok) return found;
    entries.push(...found.entries);
  }

  return { ok: true as const, entries, records: entries.map(item => item.feedback) };
}

/** A Board withdrawal is scoped to one record. Other lifecycle or integrity
 * failures remain errors and cannot be used to silently omit counterexamples. */
export function withdrawnToolFeedback(state: BoardState, asset: BoardState["assets"][number]): boolean {
  return state.tombstones.some(row => (row.entityType === "asset" && row.entityId === asset.versionId)
    || (row.entityType === "proposal" && row.entityId === asset.createdFromProposalId));
}

export function taskFeedbackFromBoard(state: BoardState, versionId: string): PipelineFailure | {
  readonly ok: true; readonly entries: readonly ToolFeedbackEntry[]; readonly records: readonly ToolTaskFeedback[];
} {
  const entries: ToolFeedbackEntry[] = [];

  for (const asset of state.assets) {
    if (!isToolFeedbackAsset(asset) || withdrawnToolFeedback(state, asset)) continue;

    const artifact = decodeToolTaskFeedbackArtifact(asset.content);
    if (artifact === undefined || !assetAvailable(state, asset) || artifact.scope !== asset.scope) {
      return pipelineFailure("invalid_tool_feedback_asset", "task feedback archive failed shape or lifecycle validation");
    }

    if (artifact.feedback.versionId !== versionId) continue;

    const uses = (state.toolUses ?? []).filter(item => artifact.feedback.useIds.includes(item.useId));
    if (uses.length !== artifact.feedback.useIds.length || uses.some(item => item.versionId !== versionId
      || item.sessionId !== artifact.feedback.sessionId || item.scope !== artifact.scope || item.contentHash !== artifact.contentHash)) {
      return pipelineFailure("tool_feedback_binding_mismatch", "archived feedback no longer binds its recorded executions");
    }

    entries.push({ feedbackVersionId: asset.versionId, feedback: artifact.feedback });
  }

  return { ok: true, entries, records: entries.map(item => item.feedback) };
}
