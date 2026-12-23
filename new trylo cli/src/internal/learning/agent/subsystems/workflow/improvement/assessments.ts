import type { WorkflowImprovementFeedback } from "./contracts.js";

/** Operator corrections replace only their own use in this execution.
 * Keep original records and hashes intact for audit and independent quality. */
export function workflowAssessmentChanges(feedback: readonly WorkflowImprovementFeedback[]) {
  const latest = new Map<string, WorkflowImprovementFeedback>();
  const retired = new Set<string>();
  const renewed = new Set<string>();
  for (let index = feedback.length - 1; index >= 0; index--) {
    const item = feedback[index]!;
    if (item.userAssessment === undefined) continue;

    const key = JSON.stringify([item.versionId, item.useId, item.executionId]);
    const current = latest.get(key);
    if (current === undefined) latest.set(key, item);
    else if (current.feedbackId !== item.feedbackId) {
      retired.add(item.feedbackId);
      if (item.userAssessment.judgment === "harmed" && current.userAssessment?.judgment === "harmed") renewed.add(item.feedbackId);
    }
  }
  return { retired, renewed };
}

/** Multiple exposures cannot multiply the execution's credit or mask another
 * use's still-active harm. Outcomes and operator judgments remain independent. */
export function executionAssessment(records: readonly WorkflowImprovementFeedback[]) {
  const { retired } = workflowAssessmentChanges(records);
  const assessments = records.flatMap(item => item.userAssessment === undefined || retired.has(item.feedbackId)
    || item.exposure === "skipped" && item.userAssessment.judgment === "helped" ? [] : [item.userAssessment]);
  return assessments.find(item => item.judgment === "harmed")
    ?? assessments.find(item => item.judgment === "helped")
    ?? assessments.at(-1);
}
