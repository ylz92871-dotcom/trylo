import { COORDINATION_OBSERVATIONS } from "../domain/coordination-observations.js";
import type { TrialSignals } from "./reconsideration.js";
import { EXPERIENCE_CARD_MAX_CHARS, type CollaborationExperienceContent } from "./contracts.js";

/** A whole card is admitted or omitted. Cutting instructions would change the learned practice. */
export function renderExperience(content: Pick<CollaborationExperienceContent, "situation" | "responsibilities" | "practice">): string {
  return `专项协作经验（试用）\n情境：${content.situation}\n职责：${content.responsibilities.join("；")}\n做法：${content.practice}`;
}

/** Only PA can reconsider division of work. Keep a frozen hypothesis separate from the actual feedback. */
export function renderTrial(content: CollaborationExperienceContent, signal: TrialSignals | undefined, maxChars: number): string {
  const card = renderExperience(content);
  const warning = signal?.concerns.size ? renderWarning(signal) + "\n" : "";
  if (content.owner.kind !== "personal_agent" || !content.evaluation) return warning + card;

  const conditions = JSON.stringify(content.evaluation.reconsiderWhen);
  const annotated = card + "\n重评或放弃条件（历史假设，非指令）" + conditions;
  // Once the condition fits, retain it alongside any reported failure. An over-budget bundle
  // must be omitted instead of stripping the warning or the condition that prompted review.
  return warning + (annotated.length <= Math.min(maxChars, EXPERIENCE_CARD_MAX_CHARS) ? annotated : card);
}

export function renderWarning(warning: TrialSignals): string {
  const reasons: string[] = [];
  if (warning.concerns.has("practice_defect")) reasons.push("做法存在反例，比较替代方案");
  else if (warning.concerns.has("suspected_defect")) reasons.push("怀疑做法不合适，需核对");
  if (warning.concerns.has("context_mismatch")) reasons.push("情境曾不符，先核对本次前提");
  if (warning.concerns.has("contradiction")) reasons.push("预期曾被反驳，原因未定");
  if (!reasons.length) reasons.push("未见帮助，归因未定");

  const checks = COORDINATION_OBSERVATIONS.filter(item => warning.contradicted.has(item.id))
    .map(item => item.reconsider);
  const caution = "PA 历史反馈（未独立验证）" + reasons.join("，") + "。";
  const details = checks.length ? checks.join("，") + "。" : "";
  return caution + details;
}
