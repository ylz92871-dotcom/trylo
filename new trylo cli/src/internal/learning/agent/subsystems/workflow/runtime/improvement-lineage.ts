import { workflowConditionKey, workflowFamilyKey, workflowPremises } from "../domain/family.js";
import type { WorkflowImprovement, WorkflowOpportunity, WorkflowProcessTask } from "../improvement/contracts.js";
import { workflowProcessKey, workflowProcessMatches } from "../improvement/index.js";
import { contentHashOf } from "../../../../control/hash.js";
import type { WorkflowImprovementBoardView } from "./improvement-contracts.js";
import { workflowAssessmentChanges } from "../improvement/assessments.js";

export function workflowImprovementLineage(opportunity: WorkflowOpportunity): string {
  return JSON.stringify([opportunity.task.scope, opportunity.task.process === undefined ? workflowFamilyKey(opportunity.task.taskFamily) : workflowProcessKey(opportunity.task.process),
    opportunity.issueKey, workflowConditionKey(opportunity.task.conditions)]);
}

export function latestWorkflowImprovement<T extends { readonly versionId: string; readonly artifact: WorkflowImprovement; readonly status: "eligible" | "blocked" | "unsettled" }>(
  versions: readonly T[], opportunity: WorkflowOpportunity): T | undefined {
  const lineage = workflowImprovementLineage(opportunity);
  return [...versions].reverse().find(item => item.status !== "unsettled" && workflowImprovementLineage(item.artifact.opportunity) === lineage);
}

/** A revised operator judgment cannot fund fresh research or keep a pending
 * veto alive. A separate direct correction in the same nomination survives. */
export function workflowCorrectionPolicy(view: WorkflowImprovementBoardView) {
  const { retired, renewed } = workflowAssessmentChanges(view.feedback);
  const active = view.opportunities.filter(({ record }) => {
    const intent = record.opportunity;
    // Renewed harm keeps the correction floor, never the obsolete research source.
    if (!intent.evidenceRefs.some(ref => retired.has(ref)) || intent.evidenceRefs.some(ref => renewed.has(ref))) return true;
    return record.evidence.some(item => intent.evidenceRefs.includes(item.ref) && !retired.has(item.ref)
      && (item.kind === "user_correction" || item.kind === "user_input"));
  });
  return {
    retired,
    allows(opportunity: WorkflowOpportunity, parentVersionId?: string, task?: WorkflowProcessTask) {
      return !opportunity.evidenceRefs.some(ref => retired.has(ref))
        && workflowCorrectionAllows(view.versions, active, opportunity, parentVersionId, task);
    },
  };
}

/** A pending correction is a floor even if its researcher failed before publishing. */
export function workflowCorrectionAllows(
  versions: readonly { readonly versionId: string; readonly artifact: WorkflowImprovement }[],
  opportunities: readonly { readonly record: { readonly opportunity: WorkflowOpportunity } }[],
  opportunity: WorkflowOpportunity, parentVersionId?: string, task?: WorkflowProcessTask,
): boolean {
  const lineage = workflowImprovementLineage(opportunity);
  // A general plan cannot bypass a correction for this more specific case.
  // Preparation and publication still concern only the original grant lineage.
  const floor = [...opportunities].reverse().find(({ record }) => {
    const intent = record.opportunity;
    if (intent.trigger !== "user_correction" || intent.issueKey !== opportunity.issueKey) return false;
    if (workflowImprovementLineage(intent) === lineage) return true;
    return task !== undefined && workflowProcessMatches(intent.task, task)
      && workflowPremises(intent.task.conditions, task.conditions) !== "contradicted";
  })?.record.opportunity;
  if (floor === undefined) return true;
  if (task !== undefined && workflowPremises(floor.task.conditions, task.conditions) === "unknown") return false;

  const matches = (candidate: WorkflowOpportunity) => candidate.opportunityId === floor.opportunityId
    && contentHashOf(candidate) === contentHashOf(floor);
  if (matches(opportunity)) return true;

  const seen = new Set<string>();
  let current = versions.find(item => item.versionId === parentVersionId);

  while (current !== undefined && !seen.has(current.versionId)) {
    seen.add(current.versionId);
    if (workflowImprovementLineage(current.artifact.opportunity) !== lineage) return false;
    if (matches(current.artifact.opportunity)) return true;
    const parentId: string | undefined = current.artifact.parentVersionId;
    current = versions.find(item => item.versionId === parentId);
  }

  return false;
}
