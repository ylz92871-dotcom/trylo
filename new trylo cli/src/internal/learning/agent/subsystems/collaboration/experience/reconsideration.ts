import type { BoardState } from "../../../../control/state.js";
import { canonicalJson, contentHashOf } from "../../../../control/hash.js";
import type { ExperienceBoundaryReceipt, ExperienceOwner, ExperienceUseFeedback } from "./contracts.js";

type Concern = "suspected_defect" | "practice_defect" | "context_mismatch" | "contradiction" | "unattributed";

export type TrialSignals = {
  readonly concerns: ReadonlySet<Concern>;
  readonly contradicted: ReadonlySet<string>;
};

/** Keep the original dispatch as the unit of attribution, including when a card appeared in a bundle. */
export function trialUses(state: BoardState, scope: string) {
  const dispatched = new Map<string, ExperienceBoundaryReceipt>();
  const feedback = new Map<string, ExperienceUseFeedback>();
  for (const receipt of state.collaborationRuntimeReceipts ?? []) {
    if (receipt.scope !== scope) continue;
    if (receipt.phase === "dispatched") dispatched.set(receipt.receiptId, receipt);
    if (receipt.phase === "use_feedback") feedback.set(receipt.usageReceiptId, receipt);
  }

  // Board also validates this relation at commit and replay. A partial read cannot attach an orphan claim.
  for (const [id, claim] of feedback) {
    const use = dispatched.get(id);
    if (!use || contentHashOf(use.owner) !== contentHashOf(claim.owner)
      || use.versionIds.length !== claim.versionIds.length || !use.versionIds.every(version => claim.versionIds.includes(version))) {
      feedback.delete(id);
    }
  }
  return { dispatched: [...dispatched.values()], feedback };
}

function concernFor(claim: ExperienceUseFeedback, versionId: string) {
  const assessment = claim.assessments?.find(item => item.versionId === versionId);
  const contrary = assessment?.observations.filter(item => item.result === "contradicted" && item.sourceRefs.length > 0) ?? [];
  if (assessment?.diagnosis === "practice_defect" && !contrary.length) {
    return { kind: "suspected_defect" as const, contrary };
  }
  if (assessment?.diagnosis === "context_mismatch" || assessment?.diagnosis === "practice_defect") {
    return { kind: assessment.diagnosis, contrary };
  }
  if (contrary.length) return { kind: "contradiction" as const, contrary };
  if (claim.outcome === "not_helped" && claim.versionIds.length === 1) {
    return { kind: "unattributed" as const, contrary };
  }
  return undefined;
}

function assessmentKey(claim: ExperienceUseFeedback, versionId: string): string {
  const item = claim.assessments?.find(assessment => assessment.versionId === versionId);
  // A paraphrase of the same assessment is not new evidence. Keep distinct readings of a shared artifact.
  const observations = item?.observations.map(observation => ({
    ...observation, sourceRefs: [...observation.sourceRefs].sort(),
  })).sort((a, b) => a.expectationId.localeCompare(b.expectationId));
  return canonicalJson({ sources: [...claim.sourceRefs].sort(), versions: [...claim.versionIds].sort(),
    outcome: claim.outcome, diagnosis: item?.diagnosis, observations });
}

export function useSignal(claim: ExperienceUseFeedback, versionId: string) {
  const concern = concernFor(claim, versionId);
  if (concern?.contrary.length) return "counterexample";
  const assessment = claim.assessments?.find(item => item.versionId === versionId);
  if (assessment?.diagnosis === "supported" && claim.outcome === "helped"
    && assessment.observations.some(item => item.result === "observed" && item.sourceRefs.length)) return "support";
  return concern ? "concern" : "unresolved";
}

/** Uses arrive in reverse Board feedback order, with recent pending dispatches last.
 * Reserve the contrast before repeating either side or filling the window with suspicions. */
export function trialUseWindow(uses: readonly ExperienceBoundaryReceipt[], versionId: string,
  feedback: ReadonlyMap<string, ExperienceUseFeedback>, limit: number): ExperienceBoundaryReceipt[] {
  const counter: ExperienceBoundaryReceipt[] = [], support: ExperienceBoundaryReceipt[] = [];
  const concerns: ExperienceBoundaryReceipt[] = [], remaining: ExperienceBoundaryReceipt[] = [];
  const seen = new Set<string>();
  for (const use of uses) {
    const claim = feedback.get(use.receiptId);
    if (!claim) {
      remaining.push(use);
      continue;
    }

    const key = assessmentKey(claim, versionId);
    if (seen.has(key)) continue;
    seen.add(key);
    switch (useSignal(claim, versionId)) {
      case "counterexample": counter.push(use); break;
      case "support": support.push(use); break;
      case "concern": concerns.push(use); break;
      case "unresolved": remaining.push(use); break;
    }
  }
  return [...counter.slice(0, 1), ...support.slice(0, 1), ...counter.slice(1),
    ...concerns, ...support.slice(1), ...remaining].slice(0, limit);
}

/** Set union is intentional. Repeated reports, retries and positive claims cannot vote a practice in or out. */
export function trialSignals(state: BoardState, scope: string, owner: ExperienceOwner): ReadonlyMap<string, TrialSignals> {
  const signals = new Map<string, { concerns: Set<Concern>; contradicted: Set<string> }>();
  const ownerHash = contentHashOf(owner);
  for (const claim of trialUses(state, scope).feedback.values()) {
    if (contentHashOf(claim.owner) !== ownerHash) continue;
    for (const versionId of claim.versionIds) {
      const concern = concernFor(claim, versionId);
      if (!concern) continue;

      const signal = signals.get(versionId) ?? { concerns: new Set<Concern>(), contradicted: new Set<string>() };
      signal.concerns.add(concern.kind);
      for (const observation of concern.contrary) signal.contradicted.add(observation.expectationId);
      signals.set(versionId, signal);
    }
  }
  return signals;
}
