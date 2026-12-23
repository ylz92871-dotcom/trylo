import type { CentralResponseTarget } from "../../learning/control/decision/prediction-input.js";
import type { BoardState } from "../../learning/control/state.js";
import { isRewardV2Fact, type RewardV2Fact } from "../../learning/reward/v2-facts.js";
import type { TopicMeasurementSelector } from "../../learning/domains/shared/topics/empirical-model.js";
import { isCentralResponseProtocol } from "./response-protocol.js";
import type { CentralResponseWindow } from "./response-source.js";

// A projected window retains the Board sequence, not the original protocol.
// Read only revocable references at that sequence. Never derive membership,
// chronology or eligibility from an unverified payload here.
function registrationRefs(fact: RewardV2Fact | undefined): readonly string[] {
  if (!fact || !isRewardV2Fact(fact)) return [];

  const body: unknown = JSON.parse(fact.payloadJson);
  if (!body || typeof body !== "object" || !("protocol" in body) || !isCentralResponseProtocol(body.protocol)) return [fact.id];
  const protocol = body.protocol;
  return [fact.id, protocol.policyFamilyRef, protocol.familySourceRef, protocol.deltaBounds.sourceRef];
}

function comparisonRefs(comparison: CentralResponseWindow["comparison"]): readonly string[] {
  switch (comparison.kind) {
    case "learning_policy_vs_frozen_baseline": return [comparison.registrationRef, comparison.assignmentRef];
    case "deployed_learning_vs_frozen_baseline": return [comparison.registrationRef, comparison.resultRef, comparison.adoptionRef];
    case "unqualified": return [];
  }
}

/** Build a prefix-local lookup, retaining the sequence at which an eligible
 * window became unavailable. Withdrawal never revives a superseded label. */
export function responseWithdrawalLookup(board: BoardState, target: CentralResponseTarget, policy: TopicMeasurementSelector) {
  const hidden = new Map(board.tombstones.filter(row => row.boardSequence <= board.sequence)
    .map(row => [row.entityId, row.boardSequence]));
  if (hidden.size === 0) return undefined;

  const registrations = new Map(board.rewardV2Facts?.filter(row => row.kind === "learning_decision"
    && row.scope === policy.scope && row.sequence <= board.sequence).map(row => [row.sequence, row]));
  const revokedAt = (refs: readonly string[]) => refs.reduce((at, ref) => Math.max(at, hidden.get(ref) ?? 0), 0);
  const inherit = (ref: string, ...parents: readonly string[]) => {
    const sequence = revokedAt(parents);
    if (sequence > 0) hidden.set(ref, Math.max(sequence, hidden.get(ref) ?? 0));
  };

  // Only exact Board references connect a deployment receipt to a version.
  for (const asset of board.assets) {
    if (asset.createdFromProposalId !== undefined) inherit(asset.versionId, asset.createdFromProposalId);
  }
  for (const use of board.toolUses ?? []) inherit(use.useId, use.versionId);
  for (const use of board.fieldings) {
    if (use.useSequence === undefined || use.useSequence <= board.sequence) inherit(use.exposureId, use.versionId, use.proposalId);
  }

  return (window: CentralResponseWindow, assignmentRefs: readonly string[], measurementRefs: readonly string[]) => {
    const { opportunity, comparison } = window;
    return revokedAt([target.key, target.referenceKey, target.baselineRuleKey, target.windowRef, policy.experimentRef,
      window.unitId, window.grantId, opportunity.opportunityId, opportunity.instanceRef, opportunity.sourceRef,
      opportunity.baselineRef, opportunity.conditionRef, opportunity.offer.offerId, opportunity.offer.policyRef,
      ...registrationRefs(registrations.get(window.registeredAtSequence)), ...comparisonRefs(comparison),
      ...assignmentRefs, ...measurementRefs]);
  };
}
