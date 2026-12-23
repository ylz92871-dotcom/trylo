import { canonicalJson, contentHashOf } from "../../learning/control/hash.js";
import type { BoardState } from "../../learning/control/state.js";
import { induceFirstSkillTrial, induceSkill } from "../../learning/domains/skill/inducer.js";
import { skillTaskFamilyKey } from "../../learning/domains/skill/conditions.js";
import { parseSkillExperience } from "./experience-file.js";
import { projectionScope } from "../content/scope.js";
import { shortId } from "../../learning/domains/shared/hash.js";
import { submitDraftCommand } from "../../learning/domains/shared/board-command.js";
import { ruleIdentity } from "../../learning/domains/shared/dual-save.js";
import { skillEvidenceWindow, skillWithdrawalWindow } from "./evidence-window.js";
import { firstTrialSource } from "./first-trial.js";
import { skillTrialCheckpoint, skillTrialJobId } from "./trial-job.js";
import { skillFeedbackTargets } from "./board.js";
import type { LearnedSkillContent } from "./contracts.js";
import { decodeLearnedSkillContent } from "./catalog.js";
import type { SkillCandidate, SkillExperience, SkillLearningGrant, SkillOpportunity } from "./runtime-contract.js";

export type CandidateSelection =
  | { readonly kind: "candidate"; readonly candidate: SkillCandidate; readonly experiences: readonly SkillExperience[]; readonly inputBytes: number }
  | { readonly kind: "waiting" | "unchanged" | "failed"; readonly reason: string; readonly experiences?: readonly SkillExperience[]; readonly inputBytes?: number };

/** Select whole comparable families: a budget must never drop a late correction. */
export function selectSkillCandidate(opportunity: SkillOpportunity, state: BoardState, grant: SkillLearningGrant, excludedFamilies: ReadonlySet<string> = new Set()): CandidateSelection {
  const groups = new Map<string, SkillExperience[]>();
  const identities = new Map<string, string>();

  if (!validSkillHistory(state)) return { kind: "failed", reason: "invalid_skill_history" };

  for (const fact of opportunity.experiences) {
    if (fact.workspaceId !== opportunity.workspaceId) continue;

    const parsed = parseSkillExperience(fact, opportunity.workspaceId);
    if (!parsed.ok) return { kind: "failed", reason: parsed.code };

    const identity = canonicalJson(fact);
    const previous = identities.get(fact.episode.id);
    if (previous !== undefined && previous !== identity) return { kind: "failed", reason: "conflicting_episode_identity" };

    if (previous !== undefined) continue;

    identities.set(fact.episode.id, identity);
    const key = canonicalJson([fact.episode.taskFamily.id, fact.episode.taskFamily.intentClass]);
    if (excludedFamilies.has(key)) continue;

    const group = groups.get(key) ?? [];

    group.push(fact);
    groups.set(key, group);
  }

  const families = [...groups].map(([key, facts]) => {
    const full = [...facts].sort((a, b) => a.episode.id.localeCompare(b.episode.id));
    const targeted = full.filter(fact => skillFeedbackTargets(state, fact).length > 0);
    return { key, full, targeted };
  });
  let waiting: CandidateSelection | undefined;
  for (const family of families.sort((a, b) => Number(b.targeted.length > 0) - Number(a.targeted.length > 0) || a.key.localeCompare(b.key))) {
    const result = selectFamily(family, opportunity, state, grant.allowance);
    if (result === undefined) continue;
    if (result.kind !== "waiting" || family.targeted.length > 0 && result.experiences !== undefined) return result;
    waiting ??= result;
  }

  return waiting ?? { kind: "unchanged", reason: "no_new_qualified_experience" };
}

type Family = { readonly key: string; readonly full: readonly SkillExperience[]; readonly targeted: readonly SkillExperience[] };
type Previous = { readonly content: LearnedSkillContent; readonly versionId: string; readonly parentVersionId?: string };

function selectFamily({ key, full, targeted }: Family, opportunity: SkillOpportunity, state: BoardState,
  allowance: SkillLearningGrant["allowance"]): CandidateSelection | undefined {
  const latest = latestSkill(state, opportunity.workspaceId, key);
  const digest = contentHashOf(full);
  const prior = latest?.content.experienceDigest === digest ? latest : undefined;
  const lifecycle = latest && state.proposals.find(item => item.proposalId === latest.content.draft.id)?.lifecycle;
  const expansion = prior && lifecycle === "shadow" ? prior.content : undefined;
  const saved = expansion?.sourceWindow;
  if (expansion && (!saved?.omittedCount || saved.selectedEpisodeIds.length >= allowance.maxEpisodes)) return undefined;

  const window = skillEvidenceWindow(full, allowance, latest?.content.draft, saved?.selectedEpisodeIds);
  if (!window.ok) {
    const withdrawal = window.reason === "family_exceeds_allowance" && targeted.length > 0
      ? skillWithdrawalWindow(full, allowance, targeted) : undefined;
    return { kind: "waiting", reason: window.reason,
      ...(withdrawal && { experiences: withdrawal.experiences, inputBytes: withdrawal.inputBytes }) };
  }

  const { experiences, inputBytes } = window;
  // An arrival outside the grant cannot justify repeating the exact
  // comparison. The complete digest remains different for a wider grant.
  if (!prior && lifecycle === "shadow" && targeted.length === 0 && experiences.length < full.length
    && contentHashOf(experiences) === latest?.content.experienceDigest) return undefined;

  const first = firstTrialSource(full, opportunity.trialRevision);
  if (prior && lifecycle !== "rejected") {
    if (lifecycle === "draft" || lifecycle === "quarantined" || lifecycle === "evaluating") {
      if (full.length === 1 && !first) return undefined;
      const proof = prior.content.sourceWindow?.selectedEpisodeIds;
      const included = new Set(experiences.map(fact => fact.episode.id));
      if (proof?.some(id => !included.has(id))) return { kind: "waiting", reason: "family_exceeds_allowance" };
      const candidate = { content: prior.content, draft: prior.content.draft, versionId: prior.versionId,
        ...(first && { firstComparisonRef: first.firstComparisonRef }),
        ...(prior.parentVersionId === undefined ? {} : { baselineVersionId: prior.parentVersionId }) };
      if (first && skillTrialCheckpoint(state, candidate, opportunity).waiting) {
        return { kind: "waiting", reason: "trial_waiting_new_opportunity" };
      }
      return { kind: "candidate", candidate, experiences, inputBytes };
    }
    if (lifecycle !== "shadow" || !addsCondition(prior.content, experiences)) return undefined;
  }
  if (prior && lifecycle === "rejected" && (full.length === 1 || retryBlocked(prior, state, opportunity))) {
    return { kind: "waiting", reason: "rejected_waiting_new_evidence" };
  }

  // Repeated reports of the same successful run never multiply support.
  const successes = experiences.filter(fact => fact.episode.outcome === "success");
  if (new Set(successes.map(fact => fact.runId)).size !== successes.length) return { kind: "failed", reason: "duplicate_run_evidence" };
  const initial = latest === undefined ? first : undefined;
  const induced = initial ? induceFirstSkillTrial(initial.episode)
    : induceSkill(experiences.map(fact => fact.episode), latest === undefined ? [] : [latest.content.draft.version]);
  if (induced.kind !== "draft") return { kind: "waiting", reason: induced.code, experiences, inputBytes };

  const draft = bindVariant(state, opportunity.workspaceId, digest, induced.draft);
  const content: LearnedSkillContent = { kind: "learned_skill", schemaVersion: 1, workspaceId: opportunity.workspaceId,
    sourceOpportunityId: opportunity.opportunityId, experienceDigest: digest, draft,
    sourceWindow: { inputDigest: digest, selectedEpisodeIds: experiences.map(fact => fact.episode.id),
      omittedCount: full.length - experiences.length, sourceRefs: experiences.map(fact => fact.sourceRef) } };
  return { kind: "candidate", candidate: { content, draft, versionId: `skill-version:${draft.id}`,
    ...(initial && { firstComparisonRef: initial.firstComparisonRef }),
    ...(latest && { baselineVersionId: latest.versionId }) }, experiences, inputBytes };
}

function retryBlocked(prior: Previous, state: BoardState, opportunity: SkillOpportunity) {
  const attempts = state.assets.filter(asset => {
    const content = decodeLearnedSkillContent(asset.content);
    return content?.workspaceId === opportunity.workspaceId && content.experienceDigest === prior.content.experienceDigest;
  });
  const sameOpportunity = prior.content.sourceOpportunityId === opportunity.opportunityId
    && (opportunity.trialRevision === undefined || state.jobs.some(job => job.jobId === skillTrialJobId(prior.versionId, opportunity)));
  return sameOpportunity || attempts.length >= 3;
}

function bindVariant(state: BoardState, workspaceId: string, digest: string, draft: LearnedSkillContent["draft"]) {
  const rejected = new Set(state.assets.flatMap(asset => {
    const content = decodeLearnedSkillContent(asset.content);
    const proposal = state.proposals.find(item => item.proposalId === asset.createdFromProposalId);
    return content?.workspaceId === workspaceId && content.experienceDigest === digest && proposal?.lifecycle === "rejected"
      ? [content.draft.variants[0]?.id ?? ""] : [];
  }));
  const preferred = draft.variants.find(variant => !rejected.has(variant.id)) ?? draft.variants[0]!;
  const scopedId = `${shortId("workspace", [workspaceId])}/${draft.scope.id}`;
  const id = shortId("skill", [scopedId, draft.id, digest, preferred.id]);
  return { ...draft, taskFamily: preferred.taskFamily, steps: preferred.steps, checks: preferred.checks,
    positiveRules: preferred.steps.map(step => `do: ${step}`), identity: ruleIdentity(preferred.steps),
    variants: [preferred, ...draft.variants.filter(variant => variant.id !== preferred.id)],
    id, scope: { ...draft.scope, id: scopedId }, command: submitDraftCommand("skill", id) };
}

/** The full-history digest alone cannot prove that a rare condition reached
 * the trial. Reopen only on strict expansion, never by swapping old support. */
function addsCondition(content: LearnedSkillContent, facts: readonly SkillExperience[]): boolean {
  const prior = content.sourceWindow;
  if (!prior?.omittedCount || prior.selectedEpisodeIds.length >= facts.length) return false;
  const now = new Set(facts.map(fact => fact.episode.id));
  if (!prior.selectedEpisodeIds.every(id => now.has(id))) return false;

  const before = new Set(prior.selectedEpisodeIds);
  const known = new Set(content.draft.variants.map(variant => skillTaskFamilyKey(variant.taskFamily)));
  return facts.some(({ episode }) => !before.has(episode.id) && episode.outcome === "success"
    && !known.has(skillTaskFamilyKey(episode.taskFamily)));
}

function validSkillHistory(state: BoardState): boolean {
  return state.assets.every(asset => {
    if (asset.kind !== "skill" || typeof asset.content !== "object" || asset.content === null || !("kind" in asset.content)
      || asset.content.kind !== "learned_skill") return true;

    const content = decodeLearnedSkillContent(asset.content);
    const proposal = state.proposals.find(item => item.proposalId === asset.createdFromProposalId);

    return content !== undefined && contentHashOf(asset.content) === asset.contentHash && asset.schemaVersion === 1
      && proposal?.proposalId === content.draft.id && proposal.assetKind === "skill"
      && proposal.scope === asset.scope && asset.scope === projectionScope(content.draft.scope);
  });
}

function latestSkill(state: BoardState, workspaceId: string, key: string): Previous | undefined {
  let latest: Previous | undefined;

  for (const asset of state.assets) {
    if (asset.kind !== "skill") continue;
    const content = decodeLearnedSkillContent(asset.content);
    if (content === undefined || content.workspaceId !== workspaceId
      || canonicalJson([content.draft.taskFamily.id, content.draft.taskFamily.intentClass]) !== key) continue;
    if (latest === undefined || content.draft.version > latest.content.draft.version) latest = { content, versionId: asset.versionId,
      ...(asset.parentVersionId === undefined ? {} : { parentVersionId: asset.parentVersionId }) };
  }

  return latest;
}
