import type { LearningAssetVersion } from "../../../../control/contracts.js";
import type { BoardState } from "../../../../control/state.js";

/** Withdraw the latest published trial without activating its predecessor. A quarantined draft has never been visible. */
export function publishedTrialHeads(state: BoardState, scope: string, branchFor: (content: unknown) => string | undefined) {
  const proposals = new Map(state.proposals.filter(p => p.scope === scope && p.domain === "collaboration")
    .map(proposal => [proposal.proposalId, proposal]));
  const withdrawn = new Set(state.tombstones.map(t => t.entityId));
  const heads = new Map<string, LearningAssetVersion>();
  const evaluated = new Set(state.appliedCommands.filter(c => c.commandId.endsWith(":evaluate")).map(c => c.commandId));

  for (const asset of state.assets) {
    if (asset.scope !== scope || asset.createdFromProposalId === undefined) continue;
    const proposal = proposals.get(asset.createdFromProposalId);
    if (!proposal || proposal.candidateRef !== asset.versionId) continue;

    // Proposal withdrawal replaces its lifecycle with "rejected". The publisher's durable evaluation
    // command distinguishes a withdrawn trial from an abandoned, never-started draft.
    const removed = withdrawn.has(proposal.proposalId);
    if (proposal.lifecycle !== "evaluating" && !(removed && evaluated.has(`${proposal.proposalId}:evaluate`))) continue;

    const key = branchFor(asset.content);
    if (key === undefined) continue;
    heads.delete(key);
    if (!removed && !withdrawn.has(asset.versionId)) heads.set(key, asset);
  }
  return heads;
}
