import type { ToolTaskFeedback } from "./task-feedback.js";
import { isHostToolDelivery, jsonDeliveryRequirement, STRICT_JSON_DELIVERY } from "./task-delivery.js";
import { distinguishes, matchSituation, situationKey, situationOf, type Situation } from "./situation-match.js";
import { correction, effectiveAssessments, type ToolUsageAssessment } from "./assessment-evidence.js";
import { conditionEvidence } from "./condition-evidence.js";

export const GUIDANCE_LINE_LENGTH = 384;

type Example = { readonly feedback: ToolTaskFeedback; readonly situation: Situation; readonly score: number };

function selectExample(examples: readonly Example[], task: Situation): Example | undefined {
  const ranked = examples.filter(row => row.score > 0).sort((left, right) => right.score - left.score);
  const best = ranked[0];
  if (best === undefined || best.score === 3) return best;

  for (const other of examples) {
    if (other === best || correction(other.feedback) === correction(best.feedback)) continue;
    // A tie on contrary examples is not resolved by whichever arrived last.
    if (other.score === best.score || !distinguishes(task, best.situation, other.situation)) return undefined;
  }
  return best;
}

function visible(feedback: ToolTaskFeedback, qualifier: string): readonly string[] {
  const line = `Task feedback ${feedback.feedbackId} (${feedback.source}; ${feedback.outcome}; situation=${feedback.situation}; attribution=${feedback.attribution}; recommendation=${feedback.recommendation}): ${feedback.summary}`;
  const complete = line + qualifier;
  return complete.length <= GUIDANCE_LINE_LENGTH ? [complete] : [];
}

function exactGuidance(feedback: ToolTaskFeedback): readonly string[] {
  if (isHostToolDelivery(feedback) || feedback.outcome !== "unsolved" || feedback.attribution !== "usage") return visible(feedback, "");

  const cue = /\p{Script=Han}/u.test(feedback.situation)
    ? " 同一用法未通过验收。先核对已有结果，调整输入或改用合适且获准的工具，避免原样重试。"
    : " This use failed acceptance. Check the result, change the input or use a suitable authorized alternative. Avoid an unchanged retry.";
  const complete = visible(feedback, cue);
  return complete.length ? complete : visible(feedback, "");
}

/** Name the action the prior result supports and keep it conditional. In
 * particular a failed use does not mean that the whole tool is broken. */
function transfer(feedback: ToolTaskFeedback, task: Situation): readonly string[] {
  const chinese = /\p{Script=Han}/u.test(task.text);
  const accepted = feedback.outcome === "solved" && feedback.recommendation === "retain";
  const action = correction(feedback)
    ? chinese ? "同条件下调整用法或换用合适且已获准的工具。" : "For the same conditions, revise this use or consider an authorized alternative."
    : accepted ? chinese ? "同条件下优先试用，按本次要求验收。" : "If conditions match, try this tool first and check the new result."
      : "";
  const text = `${action} [${feedback.source} ${feedback.feedbackId}, ${feedback.outcome}/${feedback.recommendation}] ${feedback.situation} — ${feedback.summary}`;
  return text.length <= GUIDANCE_LINE_LENGTH ? [text.trim()] : [];
}

/** Keep measured overruns discoverable without displaying another situation's
 * instructions or turning the original task's cost into a prediction. */
function costContext(examples: readonly ToolTaskFeedback[]): readonly string[] {
  for (const item of examples) {
    if (!correction(item)) continue;
    for (const metric of ["rework", "toolCalls", "cost"] as const) {
      const actual = item.observedMetrics?.[metric], baseline = item.baselineMetrics?.[metric];
      if (actual === undefined || baseline === undefined || actual <= baseline) continue;
      const line = `Other situation=${item.situation}; ${metric}=${actual} vs baseline ${baseline}. No current recommendation.`;
      if (line.length <= GUIDANCE_LINE_LENGTH) return [line];
    }
  }
  return [];
}

/** One whole example per tool, scoped by the caller to this workspace and
 * version. Neither a matching example nor a successful return verifies new data. */
export function toolFeedbackGuidance(assessments: readonly ToolUsageAssessment[], taskSituation?: string): readonly string[] {
  const latest = new Map<string, ToolTaskFeedback>();
  for (const { feedback } of [...effectiveAssessments(assessments)].reverse()) {
    const key = situationKey(feedback.situation);
    if (!latest.has(key)) latest.set(key, feedback);
  }

  if (latest.size === 0) return [];
  const exact = taskSituation === undefined ? undefined : latest.get(situationKey(taskSituation));
  if (exact !== undefined) return exactGuidance(exact);

  const examples = [...latest.values()];
  if (taskSituation === undefined) {
    const fallback = examples.find(correction) ?? examples[0];
    return fallback === undefined ? [] : visible(fallback, " Check applicability.");
  }

  const task = situationOf(taskSituation);
  const ranked = examples.filter(item => !isHostToolDelivery(item)).map(feedback => {
    const situation = situationOf(feedback.situation);
    return { feedback, situation, score: matchSituation(task, situation) };
  });
  const chosen = selectExample(ranked, task);
  const delivery = latest.get(situationKey(STRICT_JSON_DELIVERY));
  const userCorrection = chosen?.feedback.source === "user" && correction(chosen.feedback);
  if (!userCorrection && delivery?.recommendation === "change_usage" && isHostToolDelivery(delivery)
    && jsonDeliveryRequirement(taskSituation, false) !== undefined) return visible(delivery, "");
  if (chosen !== undefined) return transfer(chosen.feedback, task);
  const partial = conditionEvidence(task, ranked);
  return partial !== undefined && partial.length <= GUIDANCE_LINE_LENGTH ? [partial] : costContext(examples);
}
