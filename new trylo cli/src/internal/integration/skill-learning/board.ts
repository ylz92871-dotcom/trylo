import type { BoardCommand } from "../../learning/control/commands.js";
import type { BoardStore } from "../../learning/control/store-port.js";
import { findActivationByProposal, findProposal, type BoardState } from "../../learning/control/state.js";
import { mapSkillDraft } from "../content/skill.js";
import { projectionScope } from "../content/scope.js";
import type { SkillCandidate, SkillExperience } from "./runtime-contract.js";
import { decodeLearnedSkillContent } from "./catalog.js";
import { sameSkillTaskFamily } from "../../learning/domains/skill/conditions.js";
import type { SkillDraft } from "../../learning/domains/skill/index.js";

export class SkillBoardError extends Error {
  constructor(readonly code: string) { super(code); }
}

export async function applySkillCommand(board: BoardStore, command: BoardCommand): Promise<void> {
  const result = await board.apply(command);
  if (!result.ok) throw new SkillBoardError(result.reason);
}

export async function loadSkillBoard(board: BoardStore): Promise<BoardState> {
  const loaded = await board.load();
  if (!loaded.ok) throw new SkillBoardError(loaded.reason);
  return loaded.state;
}

/** Resume from committed phases after interruption; content is only ever committed once. */
export async function prepareSkillTrial(board: BoardStore, candidate: SkillCandidate, issuedAt: string): Promise<void> {
  let state = await loadSkillBoard(board);
  const { draft, versionId } = candidate;
  const base = { issuedAt, proposalId: draft.id };

  if (!state.proposals.some(item => item.proposalId === draft.id)) {
    const mapped = mapSkillDraft(draft, { commandId: `${draft.id}:submit`, issuedAt, risk: "low",
      hypothesis: "Conditioned procedures supported by independent task outcomes and counterexamples",
      requiredVerifiers: ["skill-execution-replay"],
      ...(candidate.baselineVersionId === undefined ? {} : { baseVersionId: candidate.baselineVersionId }) });
    if (!mapped.ok) throw new SkillBoardError(mapped.reason);
    for (const command of mapped.value) await applySkillCommand(board, command);
  }

  if (!state.assets.some(item => item.versionId === versionId)) {
    await applySkillCommand(board, { ...base, type: "commit_asset", commandId: `${draft.id}:commit`, versionId,
      schemaVersion: 1, content: candidate.content,
      ...(candidate.baselineVersionId === undefined ? {} : { parentVersionId: candidate.baselineVersionId }) });
  }

  state = await loadSkillBoard(board);

  if (state.proposals.find(item => item.proposalId === draft.id)?.lifecycle === "draft") {
    await applySkillCommand(board, { ...base, type: "quarantine", commandId: `${draft.id}:quarantine` });
  }

  state = await loadSkillBoard(board);

  if (state.proposals.find(item => item.proposalId === draft.id)?.lifecycle === "quarantined") {
    await applySkillCommand(board, { ...base, type: "start_evaluation", commandId: `${draft.id}:evaluate` });
  }
}

/** Selection and withdrawal must agree on which versions a fact can invalidate.
 * A scoped correction can arrive while a trial is awaiting its first verdict. */
export function skillFeedbackTargets(state: BoardState, fact: SkillExperience) {
  const targets: { proposalId: string; versionId: string; action: "reject" | "suspend" }[] = [];
  const correction = fact.episode.correction;
  // The legacy journal derives usedSkill from the last read before a check.
  // Only a scoped correction names the support it disproves. A failed check
  // still enters the evidence window and independent trial as a counterexample.
  if (fact.episode.outcome !== "failure" || !correction || correction.scope === "task") return targets;

  for (const asset of state.assets) {
    if (asset.kind !== "skill" || asset.createdFromProposalId === undefined) continue;

    const proposal = findProposal(state, asset.createdFromProposalId);
    if (proposal === undefined) continue;
    if (proposal.lifecycle === "shadow" || proposal.lifecycle === "active") {
      const current = findActivationByProposal(state, proposal);
      if (current?.versionId !== asset.versionId || current.pointer !== proposal.lifecycle) continue;
    } else if (!["draft", "quarantined", "evaluating"].includes(proposal.lifecycle)) continue;

    const content = decodeLearnedSkillContent(asset.content);
    if (content?.workspaceId !== fact.workspaceId) continue;
    if (!correctsSupport(fact.episode, content.draft)) continue;

    targets.push({ proposalId: proposal.proposalId, versionId: asset.versionId, action: proposal.lifecycle === "active" ? "suspend" : "reject" });
  }
  return targets;
}

function correctsSupport(episode: SkillExperience["episode"], draft: SkillDraft): boolean {
  const { correction, taskFamily } = episode;
  if (correction === undefined || correction.scope === "task") return false;
  if (draft.taskFamily.id !== taskFamily.id || draft.taskFamily.intentClass !== taskFamily.intentClass) return false;

  return draft.variants.some(variant =>
    (correction.scope === "family" || sameSkillTaskFamily(variant.taskFamily, taskFamily))
    && variant.supportEpisodeIds.some(id => correction.targetEpisodeIds.includes(id)));
}

/** Validate exposure identity independently of any targeted correction. */
export async function applySkillFeedback(board: BoardStore, experiences: readonly SkillExperience[], workspaceId: string, issuedAt: string): Promise<void> {
  for (const fact of experiences) {
    if (fact.workspaceId !== workspaceId || (fact.usedSkill === undefined && fact.episode.correction === undefined)) continue;

    const state = await loadSkillBoard(board);

    if (fact.usedSkill !== undefined) {
      const used = state.assets.find(item => item.versionId === fact.usedSkill?.versionId);
      const content = decodeLearnedSkillContent(used?.content);
      if (used === undefined || content === undefined || content.workspaceId !== workspaceId || used.contentHash !== fact.usedSkill.contentHash
        || !content.draft.variants.some(item => item.id === fact.usedSkill?.variantId && sameSkillTaskFamily(item.taskFamily, fact.episode.taskFamily))) {
        throw new SkillBoardError("feedback_binding_mismatch");
      }
    }

    for (const { proposalId, versionId, action } of skillFeedbackTargets(state, fact)) {
      const base = { commandId: `skill-feedback:${fact.episode.id}:${versionId}`, issuedAt, proposalId };
      if (action === "reject") await applySkillCommand(board, { ...base, type: action, reason: fact.sourceRef });
      else await applySkillCommand(board, { ...base, type: action, breakerReason: fact.sourceRef });
    }
  }
}

export function skillCandidateScope(candidate: SkillCandidate): string { return projectionScope(candidate.draft.scope); }
