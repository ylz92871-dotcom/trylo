import type { BoardState } from "../../learning/control/state.js";
import type { CentralPursuitCandidate } from "../../learning/control/decision/pursuit-contract.js";
import type { CentralResponseTarget } from "../../learning/control/decision/prediction-input.js";
import { isCentralResponseOpportunity, isCentralResponseTarget } from "../../learning/control/decision/prediction-validation.js";
import { isCentralDecisionStageSource, projectCentralDecisionStage } from "../../learning/control/decision/stage-projection.js";
import { isCentralPursuitObjective } from "../../learning/control/decision/pursuit-validation.js";
import { centralPursuitTreatmentRef } from "../../learning/control/decision/pursuit-resource-model.js";
import { canonicalJson, contentHashOf } from "../../learning/control/hash.js";
import type { RewardV2Draft } from "../../learning/reward/v2-facts.js";
import { identity, sequence } from "../../validation/json-shape.js";
import { centralStageUnitId } from "../central-learning/stage-unit.js";
import { createCentralPursuitObservationDraft, readCentralPursuitObservations, type CentralPursuitObservationDraft } from "./pursuit-observations.js";
import { lookupCentralResponseEvidence } from "./response-discovery.js";
import { buildCentralResponseEvidenceForecast } from "./response-forecast.js";
import { isCentralResponseProtocol, type CentralResponseProtocol } from "./response-protocol.js";
import { centralResponseRegistrationsOf, createCentralResponseWindowDraft } from "./response-registration.js";
import { centralResponseStudyCondition, centralTaskMeasurementId, isStudyHash, studyReference } from "./response-binding.js";

/** Supplied by the trusted host before any arm runs. The control digest covers
 * initial state, checker, model, permissions, tools, retry and budget rules.
 * Each task hash identifies an independent input, never an attempt or a use. */
export type CentralResponseStudy = {
  readonly expectedSequence: number;
  readonly decisionRef: string;
  readonly candidate: CentralPursuitCandidate;
  readonly target: CentralResponseTarget;
  readonly protocol: CentralResponseProtocol;
  readonly taskHashes: readonly string[];
  readonly controlsHash: string;
  readonly contrast: { readonly kind: "policy"; readonly pending: CentralPursuitObservationDraft }
    | { readonly kind: "deployment"; readonly unitId: string; readonly resultRef: string; readonly adoptionRef: string };
};

type Prediction = { readonly forecastRef: string; readonly mean: number; readonly observed: number };
type Manifest = Pick<CentralResponseStudy, "expectedSequence" | "decisionRef" | "controlsHash" | "taskHashes">
  & { readonly scope: string; readonly studyHash: string; readonly prediction: Prediction | null };

/** The host retains this receipt with its frozen inputs. Its commitment belongs
 * to the original registration. Losing the receipt loses calibration, not history. */
export type CentralResponseReceipt = {
  readonly registrationId: string; readonly manifestHash: string; readonly manifest: Manifest;
};

type Invalid = { readonly status: "invalid"; readonly reason: string };
type Plan = { readonly status: "ready"; readonly facts: readonly RewardV2Draft[]; readonly receipt: CentralResponseReceipt } | Invalid;

function initialAssignment(board: BoardState, study: CentralResponseStudy, pending: CentralPursuitObservationDraft) {
  const { opportunity, source, objective } = study.candidate;
  const draft = createCentralPursuitObservationDraft(pending);
  if (draft.status !== "ready" || pending.outcome !== "pending" || pending.supersedes !== undefined
    || pending.stageRef !== opportunity.instanceRef || pending.grantId !== source.grantId
    || pending.unitId !== centralStageUnitId(source.grantId, opportunity.instanceRef)
    || pending.scope !== opportunity.scope || pending.conditionRef !== opportunity.conditionRef
    || pending.treatmentRef !== centralPursuitTreatmentRef(opportunity.offer)
    || canonicalJson(pending.objective) !== canonicalJson(objective)) return undefined;

  const previous = readCentralPursuitObservations(board, opportunity.scope);
  return previous.status === "ready" && !previous.heads.some(row => row.unitId === pending.unitId) ? draft.value : undefined;
}

function validateStudy(board: BoardState, study: CentralResponseStudy): string | undefined {
  const { target, protocol, candidate, taskHashes, contrast } = study;
  if (!sequence(study.expectedSequence) || study.expectedSequence !== board.sequence || !identity(study.decisionRef)
    || !isStudyHash(study.controlsHash) || !Array.isArray(taskHashes) || !taskHashes.length || taskHashes.length > 512
    || !taskHashes.every(isStudyHash) || new Set(taskHashes).size !== taskHashes.length
    || !isCentralResponseProtocol(protocol) || !isCentralResponseTarget(target)
    || !isCentralDecisionStageSource(candidate?.source) || !isCentralResponseOpportunity(candidate?.opportunity)
    || !isCentralPursuitObjective(candidate.objective) || (contrast?.kind !== "policy" && contrast?.kind !== "deployment")
    || target.estimand !== (contrast.kind === "policy" ? "learning_policy_response" : "deployment_response")) return "response_study_input";

  const version = contrast.kind === "deployment" ? contrast.resultRef : undefined;
  if (contrast.kind === "deployment" && !identity(version)
    || protocol.conditionHash !== centralResponseStudyCondition(protocol, study.controlsHash, version)) {
    return "response_study_condition";
  }

  const { opportunity, source } = candidate;
  const grant = board.centralLearningGrants?.find(item => item.grantId === source.grantId);
  if (!grant || grant.scope !== opportunity.scope || grant.issueId !== source.issueId || opportunity.offer.owner.plane !== "agent"
    || (grant.domain ?? "collaboration") !== opportunity.offer.owner.domain || source.domainStage.stageRef !== opportunity.instanceRef
    || source.domainStage.kind !== opportunity.stage || source.domainStage.policyRef !== opportunity.offer.policyRef) {
    return "response_study_grant";
  }

  if (contrast.kind === "policy") {
    if (!grant.budgetId || grant.allowance.maxPromptChars < opportunity.offer.maxPromptChars
      || projectCentralDecisionStage({ board, ...source, budgetId: grant.budgetId, scope: grant.scope,
        offer: opportunity.offer }).status !== "continue_existing") return "response_study_unfunded";
  }

  const refs = [source.grantId, source.issueId, source.sourceBindingRef, opportunity.sourceRef, opportunity.instanceRef,
    opportunity.baselineRef, opportunity.offer.policyRef, study.decisionRef, protocol.familySourceRef, ...taskHashes];
  if (contrast.kind === "deployment") {
    // This contract names a single adoption, not a reusable cohort label.
    if (taskHashes.length !== 1) return "response_adoption_requires_single_task";
    refs.push(contrast.resultRef, contrast.adoptionRef);
    if (board.toolUses?.some(row => row.useId === contrast.adoptionRef)
      || board.fieldings.some(row => row.exposureId === contrast.adoptionRef)
      || board.rewardV2Facts?.some(row => row.id === contrast.adoptionRef)) return "response_adoption_already_observed";
  }
  if (board.tombstones.some(row => refs.includes(row.entityId))) return "response_study_withdrawn";
  return undefined;
}

/** Issue a prediction on this prefix only. No re-fit on the evaluation prefix,
 * no cross-protocol calibration, and no proposal success used as an estimate. */
function predictBeforeAssignment(board: BoardState, study: CentralResponseStudy): Prediction | null {
  const { candidate, target, protocol } = study;
  const discovery = lookupCentralResponseEvidence({ board, scope: protocol.scope, candidates: [candidate] });
  if (discovery.status !== "ready") return null;
  const group = discovery.groups[0];
  if (!group || canonicalJson(group.target) !== canonicalJson(target)
    || group.registrations.some(row => canonicalJson(row.protocol) !== canonicalJson(protocol))) return null;

  const grant = board.centralLearningGrants?.find(row => row.grantId === candidate.source.grantId);
  if (!grant?.budgetId) return null;
  const prediction = buildCentralResponseEvidenceForecast({ board, group, basis: { scope: protocol.scope,
    boardSequence: board.sequence, budgetId: grant.budgetId, utilityUnit: target.utilityUnit, valuationRef: study.decisionRef } });
  if (prediction.status !== "ready") return null;
  const query = prediction.forecast.queries[0];
  return query ? { forecastRef: prediction.forecast.forecastRef, mean: query.mean,
    observed: query.updateUnitIds.length + query.calibrationUnitIds.length } : null;
}

/** Plan an ordered append on the already funded Board. The original pending
 * fact is the assignment, so a host must not emit a second observation. */
export function planCentralResponseStudy(board: BoardState, study: CentralResponseStudy): Plan {
  const reason = validateStudy(board, study);
  if (reason) return { status: "invalid", reason };

  const { protocol, target, contrast, candidate, expectedSequence, controlsHash, decisionRef } = study;
  const { scope } = protocol;
  const registry = centralResponseRegistrationsOf(board, scope);
  if (registry.status !== "ready") return registry;

  // The predictor sums each fixed window. An incompatible append would
  // otherwise make every later forecast of this family fail during collection.
  if (registry.value.some(row => row.protocol?.conditionHash === protocol.conditionHash
    && row.protocol.policyFamilyRef === protocol.policyFamilyRef && canonicalJson(row.target) === canonicalJson(target)
    && row.window.measurementIds.length !== study.taskHashes.length)) {
    return { status: "invalid", reason: "response_forecast_family_window_definition" };
  }

  if (contrast.kind === "deployment" && registry.value.some(row =>
    row.window.comparison.kind === "deployed_learning_vs_frozen_baseline"
      && row.window.comparison.adoptionRef === contrast.adoptionRef)) {
    return { status: "invalid", reason: "response_adoption_already_registered" };
  }

  const assignment = contrast.kind === "policy" ? initialAssignment(board, study, contrast.pending) : undefined;
  if (contrast.kind === "policy" && !assignment) return { status: "invalid", reason: "response_study_assignment" };

  const unitId = contrast.kind === "policy" ? contrast.pending.unitId : contrast.unitId;
  const measurementIds = study.taskHashes.map(hash => centralTaskMeasurementId(protocol, hash));
  const used = new Set(measurementIds);
  if (board.rewardV2Facts?.some(row => used.has(row.id)) || registry.value.some(row =>
    row.window.unitId === unitId || row.window.measurementIds.some(id => used.has(id)))) {
    return { status: "invalid", reason: "response_study_already_observed_or_registered" };
  }

  const manifest: Manifest = { scope, studyHash: contentHashOf(study), expectedSequence, decisionRef, controlsHash, taskHashes: [...study.taskHashes],
    prediction: predictBeforeAssignment(board, study) };
  const manifestHash = contentHashOf(manifest);
  const common = { registrationRef: studyReference(manifestHash), baselineRuleKey: target.baselineRuleKey };
  const registration = createCentralResponseWindowDraft({ opportunity: candidate.opportunity,
    grantId: candidate.source.grantId, unitId, measurementIds, comparison: contrast.kind === "policy"
      ? { ...common, kind: "learning_policy_vs_frozen_baseline", assignmentRef: assignment!.id }
      : { ...common, kind: "deployed_learning_vs_frozen_baseline", resultRef: contrast.resultRef, adoptionRef: contrast.adoptionRef } },
  target, protocol);
  if (registration.status !== "ready") return registration;

  return { status: "ready", facts: assignment ? [registration.value, assignment] : [registration.value],
    receipt: { registrationId: registration.value.id, manifestHash, manifest } };
}
