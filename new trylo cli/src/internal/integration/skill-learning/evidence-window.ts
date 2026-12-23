import { canonicalJson } from "../../learning/control/hash.js";
import { skillTaskFamilyKey } from "../../learning/domains/skill/index.js";
import type { SkillDraft } from "../../learning/domains/skill/index.js";
import type { SkillExperience, SkillLearningGrant } from "./runtime-contract.js";

type Window = { readonly ok: true; readonly experiences: readonly SkillExperience[]; readonly inputBytes: number }
  | { readonly ok: false; readonly reason: string };

const bytes = (selected: readonly SkillExperience[]) => Buffer.byteLength(canonicalJson(selected), "utf8");

function evidenceSelection(all: readonly SkillExperience[], allowance: SkillLearningGrant["allowance"]) {
  const byId = new Map(all.map(fact => [fact.episode.id, fact]));
  const selected = new Map<string, SkillExperience>();
  const retain = (id: string): boolean => {
    if (selected.has(id)) return true;
    const fact = byId.get(id);
    if (fact === undefined) return false;
    selected.set(id, fact);
    return [...(fact.episode.correction?.targetEpisodeIds ?? []), ...(fact.episode.validatedAfterCorrectionIds ?? [])].every(retain);
  };

  const fits = () => selected.size <= allowance.maxEpisodes && bytes([...selected.values()]) <= allowance.maxInputBytes;

  const tryRetain = (fact: SkillExperience): boolean => {
    if (selected.has(fact.episode.id)) return true;
    if (selected.size >= allowance.maxEpisodes) return false;
    const before = new Map(selected);
    if (retain(fact.episode.id) && fits()) return true;

    selected.clear();
    for (const [id, original] of before) selected.set(id, original);
    return false;
  };

  const finish = () => {
    const experiences = [...selected.values()].sort((a, b) => a.episode.id.localeCompare(b.episode.id));
    return { ok: true as const, experiences, inputBytes: bytes(experiences) };
  };
  return { selected, retain, tryRetain, fits, finish };
}

/** When induction cannot fit, preserve complete correction chains for
 * withdrawal only. No new draft is allowed to use this partial history. */
export function skillWithdrawalWindow(all: readonly SkillExperience[], allowance: SkillLearningGrant["allowance"],
  targeted: readonly SkillExperience[]) {
  const selection = evidenceSelection(all, allowance);
  for (const fact of targeted) selection.tryRetain(fact);
  return selection.selected.size > 0 ? selection.finish() : undefined;
}

/** Sampling never discards an unresolved correction or its original demonstration.
 * Previous full provenance remains immutable in the parent Board version and raw archives.
 */
export function skillEvidenceWindow(facts: readonly SkillExperience[], allowance: SkillLearningGrant["allowance"],
  previous?: SkillDraft, expandFrom?: readonly string[]): Window {
  const all = [...facts].sort((a, b) => a.episode.id.localeCompare(b.episode.id));
  if (all.length <= allowance.maxEpisodes && bytes(all) <= allowance.maxInputBytes) return { ok: true, experiences: all, inputBytes: bytes(all) };
  if (all.length === 1) return { ok: false, reason: "family_exceeds_allowance" };

  const { retain, tryRetain, selected, fits, finish } = evidenceSelection(all, allowance);
  for (const fact of all) {
    const safetyFeedback = fact.episode.outcome === "failure" && fact.episode.correction?.scope !== "task"
      && (fact.episode.correction !== undefined || fact.usedSkill !== undefined);
    if (safetyFeedback && !retain(fact.episode.id)) return { ok: false, reason: "source_evidence_unavailable" };
  }

  for (const variant of previous?.variants ?? []) {
    // Keep two representatives while the immutable parent retains earlier support.
    for (const id of variant.supportEpisodeIds.slice(0, 2)) if (!retain(id)) return { ok: false, reason: "source_evidence_unavailable" };
  }

  // Reopening the same history requires a strict superset of its trial proof.
  for (const id of expandFrom ?? []) if (!retain(id)) return { ok: false, reason: "source_evidence_unavailable" };

  const ordinaryFailure = all.find(fact => fact.episode.outcome === "failure" && fact.episode.correction === undefined);
  if (ordinaryFailure !== undefined) retain(ordinaryFailure.episode.id);
  if (!fits()) return { ok: false, reason: "family_exceeds_allowance" };

  retainRepresentatives(all, selected, tryRetain, expandFrom === undefined ? undefined : previous);
  for (const fact of all) tryRetain(fact);
  return finish();
}

function retainRepresentatives(all: readonly SkillExperience[], selected: ReadonlyMap<string, SkillExperience>,
  tryRetain: (fact: SkillExperience) => boolean, expanding?: SkillDraft): void {
  const groups = new Map<string, SkillExperience[]>();

  for (const fact of all) {
    if (fact.episode.outcome !== "success") continue;
    const key = canonicalJson([skillTaskFamilyKey(fact.episode.taskFamily), fact.episode.steps]);
    const group = groups.get(key) ?? [];
    group.push(fact);
    groups.set(key, group);
  }

  // A corrected procedure may retain the same steps. Prefer the retest
  // covering the most distinct corrections before obsolete demonstrations.
  for (const group of groups.values()) {
    let retest: SkillExperience | undefined, covered = 0;
    for (const fact of group) {
      const refs = fact.episode.validatedAfterCorrectionIds;
      if (refs === undefined || refs.length <= covered) continue;
      const count = new Set(refs).size;
      if (count > covered) {
        retest = fact;
        covered = count;
      }
    }
    if (retest !== undefined) tryRetain(retest);
  }

  const ranked = [...groups.values()].sort((a, b) => b.length - a.length || a[0]!.episode.id.localeCompare(b[0]!.episode.id));
  if (expanding) {
    // Duplicate support cannot reopen a shadow. Give each untested
    // condition one complete example first, still subject to both limits.
    const covered = new Set(expanding.variants.map(variant => skillTaskFamilyKey(variant.taskFamily)));
    for (const group of ranked) {
      const key = skillTaskFamilyKey(group[0]!.episode.taskFamily);
      if (!covered.has(key) && group.some(tryRetain)) covered.add(key);
    }
  }

  for (const group of ranked) {
    for (const fact of group.slice(0, 2)) tryRetain(fact);
  }

  // Prefer distinct counterexamples over additional copies of the same path.
  const lesson = ({ episode }: SkillExperience) => canonicalJson([skillTaskFamilyKey(episode.taskFamily), episode.failureMode]);
  const lessons = new Set([...selected.values()].filter(fact => fact.episode.outcome === "failure").map(lesson));
  for (const fact of all) {
    if (fact.episode.outcome !== "failure" || fact.episode.correction !== undefined) continue;
    const key = lesson(fact);
    if (lessons.has(key)) continue;
    tryRetain(fact);
    if (selected.has(fact.episode.id)) lessons.add(key);
  }
}
