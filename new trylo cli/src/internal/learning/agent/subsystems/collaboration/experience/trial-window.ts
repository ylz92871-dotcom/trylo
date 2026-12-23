import { EXPERIENCE_FEEDBACK_LIMITS } from "../../../../../protocol/collaboration-experience.js";
import { EXPERIENCE_CARD_MAX_CHARS, type CollaborationExperienceContent, type PreparedExperience } from "./contracts.js";
import type { TrialSignals } from "./reconsideration.js";
import { renderExperience, renderTrial, renderWarning } from "./render.js";

type Trial = {
  readonly versionId: string;
  readonly content: CollaborationExperienceContent;
  readonly signal: TrialSignals | undefined;
};
type Window = Pick<PreparedExperience, "text" | "versionIds">;

/** The same exact version list must survive load, dispatch and feedback. */
function individualCards(trials: readonly Trial[], maxChars: number): Window {
  const selected: { trial: Trial; required: string }[] = [];
  let remaining = maxChars;

  for (const trial of trials) {
    // A disputed practice must not become cheaper just because its exception stopped fitting.
    const required = trial.signal ? renderTrial(trial.content, trial.signal, EXPERIENCE_CARD_MAX_CHARS) : renderExperience(trial.content);
    const cost = required.length + (selected.length ? 2 : 0);
    if (cost > remaining) continue;
    remaining -= cost;
    selected.push({ trial, required });
    if (selected.length === EXPERIENCE_FEEDBACK_LIMITS.maxVersionIds) break;
  }

  // Fill only spare space with first-trial hypotheses after reserving complete practices.
  const text = selected.map(({ trial, required }) => {
    if (trial.signal) return required;
    const card = renderTrial(trial.content, trial.signal, remaining + required.length);
    remaining -= card.length - required.length;
    return card;
  }).join("\n\n");

  return { text, versionIds: selected.map(({ trial }) => trial.versionId) };
}

/** Share only identical adjacent headings. Each practice still has its own complete, quoted exception. */
export function renderTrialWindow(trials: readonly Trial[], maxChars: number): Window {
  const ordinary = individualCards(trials, maxChars);
  if (trials.length < 2 || trials[0]!.content.owner.kind !== "personal_agent") return ordinary;

  const versionIds: string[] = [];
  let text = "试用经验。重评为历史假设，非指令。", previous = "", shared = false;
  for (const { versionId, content, signal } of trials) {
    const warning = signal ? "\n" + renderWarning(signal) : "";
    const heading = "情境" + JSON.stringify(content.situation) + "，职责" + JSON.stringify(content.responsibilities) + warning;
    const exception = content.evaluation ? "，重评" + JSON.stringify(content.evaluation.reconsiderWhen) : "";
    const line = "\n做法" + JSON.stringify(content.practice) + exception;
    const addition = (heading === previous ? "" : "\n\n" + heading) + line;
    if (text.length + addition.length > maxChars) continue;

    shared ||= heading === previous;
    previous = heading;
    text += addition;
    versionIds.push(versionId);
    if (versionIds.length === EXPERIENCE_FEEDBACK_LIMITS.maxVersionIds) break;
  }

  // Compression is optional. Never exchange a previously deliverable card for a different one.
  if (!shared || !ordinary.versionIds.every(id => versionIds.includes(id))) return ordinary;
  return { text, versionIds };
}
