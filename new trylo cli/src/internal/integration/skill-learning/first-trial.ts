import type { EvaluationEvidenceDraft } from "../../evaluation/types.js";
import { skillExecutionSource } from "./task-identity.js";
import type { SkillCandidate, SkillExperience, SkillOpportunity } from "./runtime-contract.js";

/** Check the whole comparable history before sampling. A clipped batch or
 * model-authored claim cannot supply a first demonstration or its control. */
export function firstTrialSource(history: readonly SkillExperience[], revision: SkillOpportunity["trialRevision"]) {
  const [fact] = history;
  if (history.length !== 1 || !fact || fact.usedSkill !== undefined || fact.qualification.kind !== "external_check"
    || fact.episode.outcome !== "success" || fact.sourceRef !== skillExecutionSource(fact.runId, fact.qualification.ref)
    || revision === undefined || !independentExecutions([fact.sourceRef, revision])) return undefined;

  return { episode: fact.episode, firstComparisonRef: revision };
}

/** A qualified source names its execution and check together. Neither can
 * serve again as a control or as a sample, even under a different fragment. */
function independentExecutions(refs: readonly string[]): boolean {
  const prefix = "execution:";
  const seen = new Set<string>();
  for (const ref of refs) {
    if (typeof ref !== "string" || !ref.startsWith(prefix)) return false;
    const parts = ref.split("#").map(part => part.trim()).filter(part => part.startsWith(prefix));
    for (const id of new Set(parts.map(part => part.slice(prefix.length).trim()))) {
      if (!id || seen.has(id)) return false;
      seen.add(id);
    }
  }
  return true;
}

/** A first trial cannot fall back to assumed historical failures. A matching
 * comparison still requires the existing independent authority receipt. */
export function matchesFirstTrial(candidate: SkillCandidate, evidence: EvaluationEvidenceDraft): boolean {
  const reference = candidate.firstComparisonRef;
  if (reference === undefined) return true;
  if (evidence.baselineRef !== reference || candidate.baselineVersionId !== undefined) return false;
  if (evidence.verdict !== "recommend_shadow") return true;

  const sources = candidate.content.sourceWindow?.sourceRefs;
  const anchors = evidence.externalAnchors;
  return sources?.length === 1 && evidence.sampleConfidence === "sufficient" && evidence.metrics?.successImproved === true
    && Array.isArray(anchors) && anchors.length >= 2 && anchors.every(item => item?.selfGenerated === false && item.result === "pass")
    && independentExecutions([...sources, reference, ...anchors.map(item => item.ref)]);
}
