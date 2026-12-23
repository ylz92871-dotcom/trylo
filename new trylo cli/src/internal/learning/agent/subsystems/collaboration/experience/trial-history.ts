import type { BoardState } from "../../../../control/state.js";
import type { ExperienceBoundaryReceipt, ExperienceUseFeedback } from "../../../../../protocol/collaboration-experience.js";
import type { CollaborationExperienceContent } from "./contracts.js";
import { isCollaborationExperienceContent } from "./parse.js";
import { experienceOwnerFingerprint, liveExperienceAssets } from "./policy.js";
import { trialUses, trialUseWindow, useSignal } from "./reconsideration.js";
import { collaborationExperienceSourcesValid } from "./provenance.js";

const DEFAULT_LIMIT = 2, MAX_LIMIT = 4, USES_PER_VERSION = 3, REFS_PER_OBSERVATION = 4;

type Observation = NonNullable<ExperienceUseFeedback["assessments"]>[number]["observations"][number];

/** Outcome and summary describe PA's whole-dispatch claim; only assessment is specific to this item version. */
type HistoryFeedback = Pick<ExperienceUseFeedback, "receiptId" | "usageReceiptId" | "summary" | "outcome" | "recordedAt"> & {
  readonly wholeDispatchVersionIds: readonly string[];
  readonly sourceRefs: readonly string[];
  readonly omittedSourceRefs: number;
  readonly assessment?: {
    readonly diagnosis: NonNullable<ExperienceUseFeedback["assessments"]>[number]["diagnosis"];
    readonly observations: readonly (Pick<Observation, "expectationId" | "result"> & {
      readonly sourceRefs: readonly string[]; readonly omittedSourceRefs: number;
    })[];
  };
};

type HistoryUse = {
  readonly dispatch: Pick<ExperienceBoundaryReceipt, "receiptId" | "boundary" | "recordedAt" | "versionIds">;
} & ({ readonly feedbackState: "not_yet_assessed"; readonly feedback?: never }
  | { readonly feedbackState: "pa_claim_recorded"; readonly feedback: HistoryFeedback });

export type CollaborationTrialHistoryItem = {
  readonly versionId: string;
  readonly familyId: string;
  readonly owner: CollaborationExperienceContent["owner"];
  readonly status: "current" | "historical";
  readonly practice: string;
  readonly situation: string;
  readonly conditions: CollaborationExperienceContent["conditions"];
  readonly responsibilities: readonly string[];
  readonly expertVersion?: number;
  readonly parentVersionId?: string;
  readonly evaluation?: CollaborationExperienceContent["evaluation"];
  readonly uses: readonly HistoryUse[];
  readonly omittedUses: number;
};

export type CollaborationTrialHistory = {
  readonly schema: "collaboration-trial-history/v1";
  readonly issueId: string;
  readonly attribution: "observational_pa_claims";
  readonly items: readonly CollaborationTrialHistoryItem[];
  readonly omittedVersions: number;
};

function projectFeedback(feedback: ExperienceUseFeedback, versionId: string): HistoryFeedback {
  const assessment = feedback.assessments?.find(item => item.versionId === versionId);
  return { receiptId: feedback.receiptId, usageReceiptId: feedback.usageReceiptId, wholeDispatchVersionIds: [...feedback.versionIds],
    summary: feedback.summary, outcome: feedback.outcome, recordedAt: feedback.recordedAt,
    sourceRefs: feedback.sourceRefs.slice(0, REFS_PER_OBSERVATION),
    omittedSourceRefs: Math.max(0, feedback.sourceRefs.length - REFS_PER_OBSERVATION),
    ...(assessment === undefined ? {} : { assessment: { diagnosis: assessment.diagnosis,
      observations: assessment.observations.map(observation => ({ expectationId: observation.expectationId, result: observation.result,
        sourceRefs: observation.sourceRefs.slice(0, REFS_PER_OBSERVATION),
        omittedSourceRefs: Math.max(0, observation.sourceRefs.length - REFS_PER_OBSERVATION) })) } }) };
}

/** Receipt timestamps can tie or arrive late. Only Board append order establishes which assessment came last. */
function indexHistory(state: BoardState, scope: string) {
  const { dispatched, feedback } = trialUses(state, scope);
  const arrival = new Map([...feedback.keys()].map((receiptId, index) => [receiptId, index]));
  const byVersion = new Map<string, ExperienceBoundaryReceipt[]>();
  for (const use of dispatched.reverse()) for (const versionId of use.versionIds) {
    const uses = byVersion.get(versionId) ?? [];
    uses.push(use);
    byVersion.set(versionId, uses);
  }
  const order = (use: ExperienceBoundaryReceipt) => arrival.get(use.receiptId) ?? -1;

  return function historyFor(versionId: string, content: CollaborationExperienceContent) {
    const fingerprint = experienceOwnerFingerprint(content.owner);
    const uses = (byVersion.get(versionId) ?? []).filter(use => experienceOwnerFingerprint(use.owner) === fingerprint)
      .sort((a, b) => order(b) - order(a));
    const window = trialUseWindow(uses, versionId, feedback, USES_PER_VERSION);
    const latest = window[0] && feedback.get(window[0].receiptId);
    const signal = latest && useSignal(latest, versionId);
    const priority = signal === "counterexample" ? 2 : signal === "support" ? 1 : 0;
    return { window, feedback, priority, arrival: priority && window[0] ? order(window[0]) : -1, count: uses.length };
  };
}

/** Learning context only: no writer, causal verdict, source authorization or implicit revision. */
export function collaborationTrialHistory(state: BoardState, input: {
  readonly scope: string; readonly issueId: string; readonly limit?: number; readonly maxChars?: number;
}): CollaborationTrialHistory {
  const requested = input.limit ?? DEFAULT_LIMIT;
  const limit = Number.isSafeInteger(requested) ? Math.max(1, Math.min(MAX_LIMIT, requested)) : DEFAULT_LIMIT;
  const maxChars = Number.isSafeInteger(input.maxChars) ? Math.max(1000, Math.min(20000, input.maxChars!)) : 12000;
  const eligible = state.assets.flatMap(asset => {
    const content = asset.content;
    if (asset.scope !== input.scope || !isCollaborationExperienceContent(content) || content.issueId !== input.issueId
      || state.tombstones.some(item => item.entityId === asset.versionId || item.entityId === asset.createdFromProposalId)
      || !collaborationExperienceSourcesValid(state, input.scope, content)) return [];
    return [{ versionId: asset.versionId, content }];
  });
  const current = new Set(liveExperienceAssets(state, input.scope).map(asset => asset.versionId));
  const historyFor = indexHistory(state, input.scope);
  const candidates = eligible.reverse().map(asset => ({ ...asset, history: historyFor(asset.versionId, asset.content) }))
    .sort((a, b) => Number(current.has(b.versionId)) - Number(current.has(a.versionId))
      || b.history.priority - a.history.priority || b.history.arrival - a.history.arrival);

  function project({ versionId, content, history }: typeof candidates[number]): CollaborationTrialHistoryItem {
    const { window, feedback } = history;
    return { versionId, familyId: content.familyId, owner: content.owner,
      situation: content.situation, conditions: content.conditions, responsibilities: content.responsibilities,
      ...(content.expertVersion === undefined ? {} : { expertVersion: content.expertVersion }),
      ...(content.parentVersionId === undefined ? {} : { parentVersionId: content.parentVersionId }),
      status: current.has(versionId) ? "current" : "historical", practice: content.practice,
      ...(content.evaluation === undefined ? {} : { evaluation: content.evaluation }),
      uses: window.map((dispatch): HistoryUse => {
        const response = feedback.get(dispatch.receiptId);
        return { dispatch: { receiptId: dispatch.receiptId, boundary: dispatch.boundary,
          recordedAt: dispatch.recordedAt, versionIds: [...dispatch.versionIds] },
          ...(response === undefined ? { feedbackState: "not_yet_assessed" }
            : { feedbackState: "pa_claim_recorded", feedback: projectFeedback(response, versionId) }) };
      }), omittedUses: history.count - window.length };
  }
  const items: CollaborationTrialHistoryItem[] = [];
  const result: CollaborationTrialHistory = { schema: "collaboration-trial-history/v1", issueId: input.issueId,
    attribution: "observational_pa_claims", items, omittedVersions: eligible.length };

  // Admit complete version metadata before its uses. Oversized feedback is omitted whole, never clipped into a different claim.
  for (const entry of candidates) {
    if (items.length === limit) break;
    const candidate = project(entry);
    const item = { ...candidate, uses: [] as HistoryUse[], omittedUses: candidate.omittedUses + candidate.uses.length };

    items.push(item);

    if (JSON.stringify(result).length > maxChars) {
      items.pop();
      continue;
    }

    for (const use of candidate.uses) {
      item.uses.push(use);
      item.omittedUses--;
      if (JSON.stringify(result).length > maxChars) {
        item.uses.pop();
        item.omittedUses++;
      }
    }
  }

  return structuredClone({ ...result, omittedVersions: eligible.length - items.length });
}
