import { toolFeedbackIsExternal, type ToolTaskFeedback } from "./task-feedback.js";
import { situationKey } from "./situation-match.js";

export type ToolUsageAssessment = {
  readonly feedbackVersionId: string;
  readonly feedback: ToolTaskFeedback;
  readonly order: number;
  /** Host-derived from returned use records, never a model's claim of having applied advice. */
  readonly observedLessonRefs?: readonly string[];
};

export function correction(feedback: ToolTaskFeedback): boolean {
  return feedback.recommendation === "avoid" || feedback.recommendation === "change_usage"
    || feedback.recommendation === "replace" || feedback.outcome === "unsolved" || feedback.outcome === "partial";
}

function actionable(feedback: ToolTaskFeedback): boolean {
  return toolFeedbackIsExternal(feedback) && (feedback.outcome !== "unknown" || feedback.recommendation !== "unknown");
}

/** Arrival order cannot make a second grade on an already corrected call new
 * evidence. Preserve the Board history and re-evaluate after a withdrawal. */
export function effectiveAssessments(rows: readonly ToolUsageAssessment[]): readonly ToolUsageAssessment[] {
  const independent = rows.filter(entry => actionable(entry.feedback)).sort((left, right) => left.order - right.order);
  const corrected = new Set<string>();

  return independent.filter(({ feedback }) => {
    const situation = situationKey(feedback.situation);
    const keys = feedback.useIds.map(id => JSON.stringify([feedback.versionId, feedback.sessionId, situation, id]));
    if (feedback.source === "user") {
      for (const key of keys) {
        if (correction(feedback)) corrected.add(key);
        else if (feedback.outcome === "solved" && feedback.recommendation === "retain") corrected.delete(key);
      }
      return true;
    }
    return !keys.some(key => corrected.has(key));
  });
}
