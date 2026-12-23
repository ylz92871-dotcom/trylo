import type { BoardState } from "../../../../control/state.js";
import { contentHashOf } from "../../../../control/hash.js";
import { decodeToolTaskFeedbackArtifact } from "../domain/evolution/task-feedback.js";
import { isHostToolDelivery } from "../domain/evolution/task-delivery.js";
import { currentDeliveryVersion } from "./tool-task-feedback.js";
import { selectToolFocusedSource } from "./central-source.js";
import { projectToolCentralFeedbackChanges } from "./central-feedback-changes.js";
import { productionFromBoard } from "./production-assets.js";

/** Resolve native quality notices again at this prefix. The owner graph proves the
 * issue link and the entire use set, including generated production descendants.
 * A plan target or selected alternative does not prove who produced the tool. */
export function readToolDeliveries(board: BoardState, scope: string, workspaceId: string, issues: ReadonlySet<string>) {
  if (!issues.size || !board.toolUses?.length) return [];
  const hidden = new Set(board.tombstones.map(row => row.entityId));
  const assets = new Map(board.assets.map((asset, index) => [asset.versionId, { asset, index }]));
  const changes = projectToolCentralFeedbackChanges(board, { scope, workspaceId });

  return changes.flatMap(change => {
    const { issueId, factRef } = change;
    if (!issues.has(issueId) || change.kind !== "quality" || !change.unitRef.startsWith("tool-assessment:delivery:")
      || change.sourceRefs.some(ref => hidden.has(ref))) return [];

    const artifact = decodeToolTaskFeedbackArtifact(assets.get(factRef)?.asset.content);
    if (!artifact) return [];
    const { feedback } = artifact;
    const { versionId, feedbackId, evidenceRefs, taskId, sessionId } = feedback;
    if (!isHostToolDelivery(feedback)
      || [feedbackId, taskId, sessionId, change.unitRef].some(ref => hidden.has(ref))) return [];

    const issue = board.learningIssues?.find(row => row.issueId === issueId);
    const source = selectToolFocusedSource(board, issue, workspaceId, scope);
    if (!source.ok || !issue || hidden.has(source.plan.trigger.proposalKey) || issue.reports.some(row => hidden.has(row.reportId)
      || ("subsystem" in row.source && (hidden.has(row.source.taskId) || hidden.has(row.source.versionId)))
      || row.evidenceRefs.some(ref => hidden.has(ref)))) return [];

    const selected = productionFromBoard(board, versionId, workspaceId);
    if (!selected.ok || selected.plan.type !== "tool_production_package" || hidden.has(selected.plan.origin.versionId)) return [];
    if (feedback.outcome === "solved" || feedback.attribution === "implementation") {
      if (!evidenceRefs.includes(`frozen-checks:${contentHashOf(selected.plan.checks)}`)) return [];
    }

    const current = currentDeliveryVersion(board, selected, versionId);
    const target = source.plan.targetVersionId;
    const relation = target === versionId || target === selected.plan.origin.versionId ? "target" : "linked";
    return [{ issueId, factRef, versionId, feedback, current, relation, grantId: source.grantId }];
  }).sort((a, b) => assets.get(a.factRef)!.index - assets.get(b.factRef)!.index);
}
