import type { WorkflowOpportunity, WorkflowProcessTask, WorkflowImprovementReputation } from "../improvement/contracts.js";
import { improvementApplies, workflowProcessMatches } from "../improvement/index.js";
import { reviewWorkflowImprovement } from "../improvement/reputation.js";
import type { WorkflowImprovementBoardView, WorkflowImprovementSelection } from "./improvement-contracts.js";
import { workflowImprovementLineage, workflowCorrectionPolicy } from "./improvement-lineage.js";
import { workflowFeedbackWindow } from "./improvement-feedback-evidence.js";
import { workflowRecoveryAvailable } from "../improvement/validation.js";

export const WORKFLOW_IMPROVEMENT_SELECTION_POLICY = "workflow:lineage-condition-reputation-selector:v1";

export { latestWorkflowImprovement, workflowImprovementLineage } from "./improvement-lineage.js";

export function workflowImprovementHeads(view: WorkflowImprovementBoardView) {
  const heads = new Map<string, WorkflowImprovementBoardView["versions"][number]>();
  for (const item of view.versions) if (item.status !== "unsettled") heads.set(workflowImprovementLineage(item.artifact.opportunity), item);
  return [...heads.values()];
}

export function selectWorkflowImprovement(view: WorkflowImprovementBoardView, task: WorkflowProcessTask,
  selection: WorkflowImprovementSelection) {
  const byId = new Map(view.versions.map(item => [item.versionId, item]));
  const corrections = workflowCorrectionPolicy(view);
  const byVersion = new Map<string, WorkflowImprovementBoardView["feedback"][number][]>();
  for (const item of view.feedback) {
    const group = byVersion.get(item.versionId) ?? [];
    group.push(item);
    byVersion.set(item.versionId, group);
  }

  const candidates = workflowImprovementHeads(view).flatMap((head, order) => {
    if (selection.issueKey !== undefined && head.artifact.opportunity.issueKey !== selection.issueKey) return [];

    if (!workflowProcessMatches(head.artifact.opportunity.task, task)) return [];

    let current: typeof head | undefined = head;
    let preferred: (typeof head & ReturnType<typeof reviewWorkflowImprovement>) | undefined;
    const lineage = workflowImprovementLineage(head.artifact.opportunity);
    const seen = new Set<string>();

    while (current !== undefined && !seen.has(current.versionId)) {
      seen.add(current.versionId);

      if (workflowImprovementLineage(current.artifact.opportunity) !== lineage) break;

      if (current.status === "eligible" && improvementApplies(current.artifact, task)
        && workflowRecoveryAvailable(current.artifact.proposal.procedure)
        && !current.artifact.evidence.some(item => corrections.retired.has(item.ref))
        && corrections.allows(current.artifact.opportunity, current.artifact.parentVersionId, task)) {
        const review = reviewWorkflowImprovement(current.artifact, byVersion.get(current.versionId) ?? [], current.versionId, task);
        const { reputation } = review;
        const isHead = current === head;
        const usable = isHead || reputation.processQualityPasses > 0 || reputation.standing === "user_supported";
        if (usable && reputation.standing !== "needs_revision") {
          // A targeted trial may test the new head. Ordinary handoffs keep the
          // nearest supported procedure until another earns independent support.
          const candidate = { ...current, ...review };
          if (reputation.standing === "supported" || isHead && selection.versionId === current.versionId) {
            preferred = candidate;
            break;
          }
          // A single measured improvement can win a trial over an unproven
          // revision. It neither promotes the trial nor displaces support.
          if (preferred === undefined || reputation.improvements > 0 && preferred.reputation.improvements === 0
            && preferred.reputation.standing !== "user_supported") {
            preferred = candidate;
          }
        }
      }

      const parentId: string | undefined = current.artifact.parentVersionId;
      current = parentId === undefined ? undefined : byId.get(parentId);
    }

    if (preferred === undefined || selection.versionId !== undefined && selection.versionId !== preferred.versionId) return [];
    return [{ ...preferred, order, ...(preferred.versionId === head.versionId ? {} : { fallbackFromVersionId: head.versionId }) }];
  });
  return candidates.sort((left, right) => reputationPriority(right.reputation) - reputationPriority(left.reputation) || right.order - left.order)[0];
}

function reputationPriority(reputation: WorkflowImprovementReputation): number {
  if (reputation.standing === "supported") return 6;
  if (reputation.standing === "user_supported") return 5;
  if (reputation.improvements > 0) return 4;
  if (reputation.processQualityPasses > 0) return 3;
  return reputation.standing === "trial" ? 2 : 1;
}

export function workflowImprovementHistory(view: WorkflowImprovementBoardView, opportunity: WorkflowOpportunity) {
  const { retired } = workflowCorrectionPolicy(view);
  const adverse = new Set(view.feedback.filter(item => item.quality === "failed"
    || item.userAssessment?.judgment === "harmed" && !retired.has(item.feedbackId)).map(item => item.versionId));
  const history = view.versions.filter(item => workflowProcessMatches(item.artifact.opportunity.task, opportunity.task)
    && !item.artifact.evidence.some(fact => retired.has(fact.ref))
    && (item.artifact.opportunity.issueKey === opportunity.issueKey || adverse.has(item.versionId)));
  const ids = new Set(history.map(item => item.versionId));
  return { history: history.slice(-4), feedback: workflowFeedbackWindow(view.feedback.filter(item => ids.has(item.versionId))) };
}
