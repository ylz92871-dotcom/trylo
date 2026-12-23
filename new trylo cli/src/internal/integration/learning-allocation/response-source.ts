import type { BoardState } from "../../learning/control/state.js";
import type { CentralResponseHistory, CentralResponseOpportunity, CentralResponseTarget } from "../../learning/control/decision/prediction-input.js";
import { canonicalJson, contentHashOf } from "../../learning/control/hash.js";
import { activeEmpiricalTopicSupport, type TopicMeasurementSelector, type TopicPairedMeasurement } from "../../learning/domains/shared/topics/empirical-model.js";
import { topicMeasurements } from "../learning-topics/measurement-source.js";
import { fields, identity, sequence } from "../../validation/json-shape.js";
import { isCentralResponseOpportunity, isCentralResponseTarget } from "../../learning/control/decision/prediction-validation.js";
import { isCentralPursuitObservation } from "../../learning/control/decision/pursuit-validation.js";
import { centralPursuitTreatmentRef } from "../../learning/control/decision/pursuit-resource-model.js";
import { isRewardV2Fact } from "../../learning/reward/v2-facts.js";
import { createCentralPursuitObservationDraft } from "./pursuit-observations.js";
import { studyBindingMatches, taskProvenance } from "./response-binding.js";
import { responseWithdrawalLookup } from "./response-withdrawal.js";

/** Owned by the original stage/feedback host, registered before reading the outcomes.
 * A raw two-arm experiment does not itself establish a policy/deployment contrast. */
export type CentralResponseWindow = {
  readonly opportunity: CentralResponseOpportunity;
  readonly unitId: string;
  readonly registeredAtSequence: number;
  readonly grantId: string;
  readonly measurementIds: readonly string[];
  readonly comparison: { readonly kind: "deployed_learning_vs_frozen_baseline"; readonly resultRef: string;
    readonly adoptionRef: string; readonly registrationRef: string; readonly baselineRuleKey: string }
    | { readonly kind: "learning_policy_vs_frozen_baseline";
      /** Precomputed original pending fact ID; append that fact after this window's registration. */
      readonly assignmentRef: string;
      readonly registrationRef: string; readonly baselineRuleKey: string }
    | { readonly kind: "unqualified"; readonly reason: string };
  readonly boundary: "open" | "complete";
};

export type CentralResponseHistorySourceResult = { readonly status: "ready"; readonly history: readonly CentralResponseHistory[];
  readonly sourceRef: string } | { readonly status: "invalid"; readonly reason: string };

const ASSIGNMENT_PENDING_REASON = "response_assignment_pending";
const WITHDRAWN_REASON = "response_window_withdrawn";

export function isUnavailableCentralResponse(history: CentralResponseHistory): boolean {
  return history.outcome.kind === "unknown" && history.outcome.reason === WITHDRAWN_REASON;
}

export function sameCentralResponseSelector(left: TopicMeasurementSelector, right: TopicMeasurementSelector): boolean {
  return left.scope === right.scope && left.experimentRef === right.experimentRef
    && left.experimentVersion === right.experimentVersion && left.conditionHash === right.conditionHash
    && left.utilityUnit === right.utilityUnit;
}

/** Shared qualification check for partial-support adapters that reread members. */
export function hasPendingCentralResponseAssignment(history: CentralResponseHistory): boolean {
  return history.outcome.kind === "unknown" && history.outcome.reason === ASSIGNMENT_PENDING_REASON;
}

/** Internal source seam: rows/active must already be validated by the original
 * same-family activeEmpiricalTopicSupport resolver. No revision owner is created. */
export function centralResponseMeasurementHead(id: string, rows: readonly TopicPairedMeasurement[], active: readonly TopicPairedMeasurement[]) {
  let current = rows.find(row => row.id === id);

  // activeEmpiricalTopicSupport has already rejected cycles, forks and missing parents.
  while (current !== undefined) {
    const next = rows.find(row => row.supersedes === current!.id);
    if (next === undefined) break;
    current = next;
  }

  const head = current === undefined ? undefined : active.find(row => row.id === current!.id);
  let origin = head;

  const lineageRefs = [id], lineage: TopicPairedMeasurement[] = [];
  while (origin !== undefined) {
    lineage.push(origin);
    lineageRefs.push(origin.id, origin.sourceRef);
    const adoption = taskProvenance(origin.provenanceJson)?.adoption;
    if (adoption?.kind === "used") lineageRefs.push(adoption.versionRef, adoption.useRef);
    if (origin.supersedes === undefined) break;
    origin = rows.find(row => row.id === origin!.supersedes);
  }

  return { head, origin, lineageRefs, lineage };
}

export function isCentralResponseWindow(window: unknown, through: number, target: CentralResponseTarget): window is CentralResponseWindow {
  return fields(window, ["opportunity", "unitId", "registeredAtSequence", "grantId", "measurementIds", "comparison", "boundary"])
    && identity(window.unitId) && identity(window.grantId)
    && sequence(window.registeredAtSequence) && window.registeredAtSequence <= through
    && (window.boundary === "open" || window.boundary === "complete")
    && Array.isArray(window.measurementIds) && window.measurementIds.length > 0 && window.measurementIds.length <= 512
    && window.measurementIds.every(identity) && new Set(window.measurementIds).size === window.measurementIds.length
    && isCentralResponseOpportunity(window.opportunity)
    && window.opportunity.targetRef === target.key && window.opportunity.windowRef === target.windowRef
    && (fields(window.comparison, ["kind", "reason"]) && window.comparison.kind === "unqualified"
        && target.estimand !== "learning_policy_response" && identity(window.comparison.reason)
      || fields(window.comparison, ["kind", "resultRef", "adoptionRef", "registrationRef", "baselineRuleKey"])
        && window.comparison.kind === "deployed_learning_vs_frozen_baseline"
        && target.estimand !== "learning_policy_response"
        && [window.comparison.resultRef, window.comparison.adoptionRef, window.comparison.registrationRef].every(identity)
        && window.comparison.baselineRuleKey === target.baselineRuleKey
      || fields(window.comparison, ["kind", "assignmentRef", "registrationRef", "baselineRuleKey"])
        && window.comparison.kind === "learning_policy_vs_frozen_baseline" && target.estimand === "learning_policy_response"
        && [window.comparison.assignmentRef, window.comparison.registrationRef].every(identity)
        && window.comparison.baselineRuleKey === target.baselineRuleKey);
}

type StageAssignment = { readonly status: "confirmed"; readonly sequence: number; readonly sourceRefs: readonly string[] }
  | { readonly status: "pending" | "invalid" };

/** An assignment is the original writer's initial pending stage unit. It does
 * not require adoption/success, and a later qualification revision cannot turn
 * a previously unassigned unit into an eligible whole-policy observation. The
 * original treatment fingerprint binds policy and resource caps; later grant
 * state cannot reconstruct that frozen input. */
function prospectiveStageAssignment(board: BoardState, window: CentralResponseWindow): StageAssignment {
  if (window.comparison.kind !== "learning_policy_vs_frozen_baseline") return { status: "invalid" };

  const assignmentRef = window.comparison.assignmentRef;
  const fact = board.rewardV2Facts?.find(row => row.id === assignmentRef);
  if (fact === undefined || fact.sequence > board.sequence) return { status: "pending" };

  if (!isRewardV2Fact(fact) || fact.kind !== "feedback" || fact.sequence <= window.registeredAtSequence
    || !["central-pursuit-outcome-v1", "central-pursuit-outcome-v2"].includes(fact.algorithmVersion)) return { status: "invalid" };

  let raw: unknown;

  try { raw = JSON.parse(fact.payloadJson); }
  catch { return { status: "invalid" }; }

  if (!fields(raw, ["schemaVersion", "observation"])) return { status: "invalid" };

  const observation: unknown = Object.assign({}, raw.observation, { sequence: fact.sequence });
  if (!isCentralPursuitObservation(observation) || observation.outcome !== "pending") return { status: "invalid" };

  const { sequence: observedAt, ...input } = observation;
  const draft = createCentralPursuitObservationDraft(input);
  const bound = draft.status === "ready" && draft.value.id === fact.id && draft.value.algorithmVersion === fact.algorithmVersion
    && draft.value.payloadJson === canonicalJson(raw)
    && fact.scope === window.opportunity.scope && observation.scope === window.opportunity.scope
    && observation.unitId === window.unitId && observation.conditionRef === window.opportunity.conditionRef
    && observation.grantId === window.grantId && observation.stageRef === window.opportunity.instanceRef
    && observation.treatmentRef === centralPursuitTreatmentRef(window.opportunity.offer);

  return bound ? { status: "confirmed", sequence: observedAt, sourceRefs: [observation.sourceRef, observation.revisionRef,
    observation.objective.instanceId, observation.objective.familySourceRef, observation.treatmentRef] } : { status: "invalid" };
}

function windowOutcome(window: CentralResponseWindow, assignment: StageAssignment | null,
  selected: readonly (TopicPairedMeasurement | undefined)[], withdrawnAt: number): CentralResponseHistory["outcome"] {
  if (withdrawnAt > 0) return { kind: "unknown", reason: WITHDRAWN_REASON };
  if (assignment?.status === "pending") return { kind: "unknown", reason: ASSIGNMENT_PENDING_REASON };
  if (window.comparison.kind === "unqualified") return { kind: "unknown", reason: window.comparison.reason };
  if (window.boundary !== "complete") return { kind: "unknown", reason: "response_window_open" };

  let candidateUtility = 0, baselineUtility = 0;
  for (const row of selected) {
    if (row?.kind !== "measured") return { kind: "unknown", reason: "response_window_feedback_missing" };
    candidateUtility += row.candidateUtility;
    baselineUtility += row.baselineUtility;
  }
  return { kind: "paired_window", candidateUtility, baselineUtility };
}

/** Pure read of the existing Board and registered comparison windows. No ledger or IO.
 * Whole-policy windows precede an immutable original pending stage assignment;
 * deployed-only windows retain their result/adoption meaning. Opaque source refs
 * and stage qualification never replace an actual paired utility measurement. */
type SourceInput = {
  readonly board: BoardState;
  readonly target: CentralResponseTarget;
  readonly measurementPolicy: TopicMeasurementSelector;
  readonly windows: readonly CentralResponseWindow[];
};

export function buildCentralResponseHistoryFromBoard(input: SourceInput): CentralResponseHistorySourceResult {
  const result = qualifyCentralResponseMembers(input);
  if (result.status !== "ready") return result;
  return { status: "ready", history: result.history, sourceRef: result.sourceRef };
}

/** Partial support and delayed review use exactly the same qualified heads.
 * Ineligible windows retain their original IDs and no readable members. */
export function qualifyCentralResponseMembers(input: SourceInput): CentralResponseHistorySourceResult &
  ({ status: "invalid" } | { status: "ready"; members: ReadonlyMap<string, TopicPairedMeasurement> }) {
  const { board, target, measurementPolicy: policy, windows } = input;

  if (!isCentralResponseTarget(target) || !Array.isArray(windows) || !windows.every(window => isCentralResponseWindow(window, board.sequence, target))
    || new Set(windows.map(window => window.unitId)).size !== windows.length
    || target.utilityUnit !== policy.utilityUnit) return { status: "invalid", reason: "response_window_binding" };

  // Corrupt canonical records are an engineering failure, never a missing response label.
  const rows = topicMeasurements(board.rewardV2Facts ?? [], policy.scope).filter(row => row.sequence <= board.sequence);
  const active = activeEmpiricalTopicSupport(policy, rows, board.sequence);
  if (active === undefined) return { status: "invalid", reason: "response_measurement_revision_conflict" };

  // Walk only the family whose revision graph the canonical resolver validated.
  const family = rows.filter(row => sameCentralResponseSelector(row, policy));
  const withdrawal = responseWithdrawalLookup(board, target, policy);
  const used = new Set<string>(), history: CentralResponseHistory[] = [];
  const members = new Map<string, TopicPairedMeasurement>();
  const sourceWindows: readonly CentralResponseWindow[] = windows;

  for (const window of sourceWindows) {
    const grant = board.centralLearningGrants?.find(row => row.grantId === window.grantId);
    const owner = window.opportunity.offer.owner;
    if (grant === undefined || grant.scope !== policy.scope || window.opportunity.scope !== policy.scope
      || owner.plane !== "agent" || (grant.domain ?? "collaboration") !== owner.domain
      || window.opportunity.conditionRef !== policy.conditionHash) return { status: "invalid", reason: "response_investment_binding" };

    const assignment = target.estimand === "learning_policy_response" ? prospectiveStageAssignment(board, window) : null;
    if (assignment?.status === "invalid") {
      return { status: "invalid", reason: "response_assignment_binding" };
    }

    const chains = window.measurementIds.map(id => centralResponseMeasurementHead(id, family, active));

    // Registration must precede the original measurement, not just a late correction.
    if (chains.some(chain => chain.origin !== undefined && chain.origin.sequence <= window.registeredAtSequence)) {
      return { status: "invalid", reason: "response_window_postselected" };
    }

    if (assignment?.status === "confirmed" && chains.some(chain => chain.origin !== undefined && chain.origin.sequence <= assignment.sequence)) {
      return { status: "invalid", reason: "response_assignment_postselected" };
    }

    const comparison = window.comparison;
    if (chains.some((chain, index) => chain.lineage.some(row =>
      !studyBindingMatches(comparison, window.measurementIds[index]!, row)))) {
      return { status: "invalid", reason: "response_study_manifest_mismatch" };
    }

    const selected = chains.map(chain => chain.head);

    for (const row of selected) {
      if (row === undefined) continue;
      if (used.has(row.id)) return { status: "invalid", reason: "response_window_reused_measurement" };
      used.add(row.id);
    }

    const withdrawnAt = withdrawal?.(window, assignment?.status === "confirmed" ? assignment.sourceRefs : [],
      chains.flatMap(chain => chain.lineageRefs)) ?? 0;
    const outcome = windowOutcome(window, assignment, selected, withdrawnAt);
    if (!withdrawnAt && assignment?.status !== "pending" && comparison.kind !== "unqualified") {
      for (const [index, row] of selected.entries()) {
        if (row) members.set(window.measurementIds[index]!, row);
      }
    }
    const sourceRef = `response-window:${contentHashOf(withdrawnAt > 0
      ? { window, withdrawnAt, sequence: board.sequence } : { window, selected, sequence: board.sequence })}`;

    history.push({ ...window.opportunity, unitId: window.unitId, sourceRef,
      sequence: Math.max(withdrawnAt, window.registeredAtSequence, assignment?.status === "confirmed" ? assignment.sequence : 0,
        ...selected.map(row => row?.sequence ?? 0)),
      // Stable episode order is separate from the latest label's as-of boundary.
      episodeSequence: Math.max(window.registeredAtSequence, ...chains.map(chain => chain.origin?.sequence ?? 0)),
      revisionRef: sourceRef, outcome });
  }

  return { status: "ready", members, history, sourceRef: `response-history:${contentHashOf({ target, policy, windows, history, sequence: board.sequence })}` };
}
