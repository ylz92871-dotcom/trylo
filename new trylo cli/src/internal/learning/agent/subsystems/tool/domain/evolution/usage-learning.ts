import { toolFeedbackIsExternal } from "./task-feedback.js";
import { effectiveAssessments, type ToolUsageAssessment } from "./assessment-evidence.js";
import { GUIDANCE_LINE_LENGTH } from "./feedback-advice.js";
import { matchSituation, situationKey, situationOf } from "./situation-match.js";
export type { ToolUsageAssessment } from "./assessment-evidence.js";
export { toolFeedbackGuidance } from "./feedback-advice.js";

export type ToolUsageLesson = {
  readonly decisionVersionId: string;
  readonly toolVersionId: string;
  readonly toolId: string;
  readonly usage: string;
  readonly situations: readonly string[];
  readonly exclusions: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly order: number;
};

export type ToolUsageStanding = "proposed" | "supported" | "contested" | "withdrawn" | "superseded";

type ConditionStanding = { readonly situation: string; readonly standing: ToolUsageStanding; readonly assessmentRefs: readonly string[] };

export type AssessedToolUsageLesson = ToolUsageLesson & {
  readonly standing: ToolUsageStanding;
  readonly assessmentRefs: readonly string[];
  readonly effectiveSituations: readonly string[];
  readonly conditionStandings: readonly ConditionStanding[];
};

/** A usage lesson changes what the model sees, never tool availability. Same-version
 * corrections can retract advice; neither a model opinion nor reported savings is a verdict. */
export function assessToolUsageLessons(lessons: readonly ToolUsageLesson[], assessments: readonly ToolUsageAssessment[]): readonly AssessedToolUsageLesson[] {
  return lessons.map(lesson => {
    const later = lessons.filter(other => other.toolVersionId === lesson.toolVersionId && other.order > lesson.order);
    const conditionStandings = lesson.situations.map(situation => {
      const key = situationKey(situation);
      const relevant = assessments.filter(entry => entry.order > lesson.order && entry.feedback.versionId === lesson.toolVersionId
        && key === situationKey(entry.feedback.situation) && toolFeedbackIsExternal(entry.feedback))
        .sort((left, right) => left.order - right.order);
      let standing: ToolUsageStanding = later.some(other => other.situations.some(item => situationKey(item) === key)) ? "superseded" : "proposed";

      for (const { feedback, observedLessonRefs } of effectiveAssessments(relevant)) {
        if (standing === "superseded") break;
        if (feedback.recommendation === "avoid" || feedback.recommendation === "replace") standing = "withdrawn";
        else if (feedback.recommendation === "change_usage" || (feedback.attribution === "usage"
          && (feedback.outcome === "unsolved" || feedback.outcome === "partial"))) standing = "contested";
        else if (feedback.recommendation === "retain" && feedback.outcome === "solved"
          && observedLessonRefs?.includes(lesson.decisionVersionId)) standing = "supported";
      }

      return { situation, standing, assessmentRefs: relevant.map(entry => entry.feedbackVersionId) };
    });
    const effective = conditionStandings.filter(condition => condition.standing === "proposed" || condition.standing === "supported");

    return { ...lesson, standing: lessonStanding(conditionStandings), conditionStandings, assessmentRefs: conditionStandings.flatMap(condition => condition.assessmentRefs),
      effectiveSituations: effective.map(condition => condition.situation) };
  });
}

function lessonStanding(conditions: readonly ConditionStanding[]): ToolUsageStanding {
  const usable = conditions.filter(condition => condition.standing === "proposed" || condition.standing === "supported");
  if (usable.length > 0) return usable.every(condition => condition.standing === "supported") ? "supported" : "proposed";
  if (conditions.some(condition => condition.standing === "withdrawn")) return "withdrawn";
  return conditions.some(condition => condition.standing === "contested") ? "contested" : "superseded";
}

/** Conditions remain visible even without a situation tag: the normal execution
 * model can assess semantic relevance without another retrieval/model call. */
export function toolUsageLessonGuidance(lessons: readonly AssessedToolUsageLesson[], taskSituation?: string): readonly string[] {
  return toolUsageLessonAdvice(lessons, taskSituation).map(row => row.text);
}

export function toolUsageLessonAdvice(lessons: readonly AssessedToolUsageLesson[], taskSituation?: string): readonly { readonly decisionVersionId: string; readonly text: string }[] {
  if (lessons.length === 0) return [];
  const task = taskSituation === undefined ? undefined : situationOf(taskSituation);
  const eligible = lessons.flatMap(lesson => {
    if (lesson.standing !== "proposed" && lesson.standing !== "supported") return [];
    if (task === undefined) return [{ lesson, score: 0 }];
    if (lesson.exclusions.some(exclusion => matchSituation(task, situationOf(exclusion)) > 0)) return [];

    const score = Math.max(...lesson.effectiveSituations.map(value => matchSituation(task, situationOf(value))));
    if (lesson.conditionStandings.some(condition => !lesson.effectiveSituations.includes(condition.situation)
      && matchSituation(task, situationOf(condition.situation)) >= score)) return [];
    return score > 0 ? [{ lesson, score }] : [];
  }).sort((left, right) => right.score - left.score || right.lesson.order - left.lesson.order);
  return eligible.flatMap(({ lesson }) => {
    const status = lesson.standing === "supported" ? "task feedback supports this proposal" : "model proposal";
    const text = `Conditional usage (${status}; ${lesson.decisionVersionId.slice(-12)}): when ${lesson.effectiveSituations.join("; ")}, ${lesson.usage}`
    + (lesson.exclusions.length === 0 ? "" : ` Do not apply when ${lesson.exclusions.join("; ")}.`)
    + " Assess relevance; advice grants no authority.";

    // Never truncate an exception away to fit the provider description. Oversized
    // lessons remain in the explicit context view with all of their conditions.
    return text.length <= GUIDANCE_LINE_LENGTH ? [{ decisionVersionId: lesson.decisionVersionId, text }] : [];
  }).slice(0, 2).reverse();
}
