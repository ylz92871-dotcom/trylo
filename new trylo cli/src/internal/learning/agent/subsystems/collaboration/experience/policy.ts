import { contentHashOf } from "../../../../control/hash.js";
import type { BoardState } from "../../../../control/state.js";
import type { CollaborationExperienceContent, ExperienceOwner, PrepareExperienceInput, PreparedExperience } from "./contracts.js";
import { isCollaborationExperienceContent } from "./parse.js";
import { collaborationExperienceSourcesValid } from "./provenance.js";
import { trialSignals } from "./reconsideration.js";
import { renderTrialWindow } from "./trial-window.js";
import { liveExperienceAssets } from "./lineage.js";

export { liveExperienceAssets } from "./lineage.js";

export const COLLABORATION_EXPERIENCE_SELECTION_POLICY = "collaboration:owner-family-draft-condition-selector:v1";

export function experienceOwnerFingerprint(owner: ExperienceOwner): string {
  return `experience-owner:${contentHashOf(owner)}`;
}

export function experienceConditionsMatch(content: Pick<CollaborationExperienceContent, "owner" | "conditions" | "expertVersion">,
  input: PrepareExperienceInput): boolean {
  if (experienceOwnerFingerprint(content.owner) !== experienceOwnerFingerprint(input.owner)) return false;

  if (content.expertVersion !== undefined && content.expertVersion !== input.expertVersion) return false;

  const c = content.conditions, context = input.context;

  return (c.expertDraft === undefined ? input.expertDraft === undefined : contentHashOf({ draft: c.expertDraft }) === contentHashOf({ draft: input.expertDraft }))
    && (c.useScope === undefined || contentHashOf({ scope: c.useScope }) === contentHashOf({ scope: context?.useScope }))
    && (c.surface === undefined || c.surface === context?.surface)
    && (c.taskFamily === undefined || c.taskFamily === context?.taskFamily)
    && (c.dependency === undefined || c.dependency === context?.dependency)
    && (c.responsibility === undefined || context?.responsibilities?.includes(c.responsibility) === true);
}

/** Compare only satisfied restrictions. Missing or conflicting context cannot earn priority. */
export function experienceSpecificity(content: CollaborationExperienceContent): number {
  const c = content.conditions;
  return [c.taskFamily, c.dependency, c.responsibility, c.surface, c.useScope, content.expertVersion]
    .filter(field => field !== undefined).length;
}

export function selectExperience(state: BoardState, scope: string, input: PrepareExperienceInput): PreparedExperience {
  const signals = trialSignals(state, scope, input.owner);
  const candidates = liveExperienceAssets(state, scope).slice().reverse().flatMap(asset => {
    if (!isCollaborationExperienceContent(asset.content) || !experienceConditionsMatch(asset.content, input)
      || !collaborationExperienceSourcesValid(state, scope, asset.content)) return [];
    const signal = signals.get(asset.versionId);
    return [{ versionId: asset.versionId, content: asset.content, signal, specificity: experienceSpecificity(asset.content) }];
  }).sort((a, b) => b.specificity - a.specificity);

  const { text, versionIds } = renderTrialWindow(candidates, input.maxChars);

  return { text, versionIds, selectionId: `experience-selection:${contentHashOf({ scope, input, versionIds, text })}` };
}
