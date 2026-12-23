import { contentHashOf } from "../../learning/control/hash.js";
import type { BoardState } from "../../learning/control/state.js";
import { projectCentralStageCost, type CentralStageCostInput } from "../../learning/control/decision/prediction-cost.js";
import type { CentralResponseCost } from "../../learning/control/decision/prediction-input.js";
import { identity, sequence } from "../../validation/json-shape.js";
import { centralResponseRegistrationsOf } from "./response-registration.js";
import { qualifyCentralResponseMembers, hasPendingCentralResponseAssignment, isUnavailableCentralResponse } from "./response-source.js";
import { centralTaskMeasurementId, isStudyHash, studyReference, taskProvenance } from "./response-binding.js";
import type { CentralResponseReceipt } from "./response-study.js";

export type CentralResponseCosts = {
  /** The grant is always read from the original Board, never a caller's balance. */
  readonly learning?: Omit<CentralStageCostInput, "grant">;
  /** A separate external bill. Neither the grant nor WS1 allocates it automatically. */
  readonly maintenance?: { readonly tokens: number; readonly sourceRef: string };
};

const invalid = (reason: string) => ({ status: "invalid" as const, reason });

export function resolveCentralStudy(board: BoardState, receipt: CentralResponseReceipt) {
  const manifest = receipt?.manifest;
  if (!identity(receipt?.registrationId) || !manifest || !isStudyHash(receipt.manifestHash)
    || !Array.isArray(manifest.taskHashes) || !manifest.taskHashes.every(isStudyHash)
    || contentHashOf(manifest) !== receipt.manifestHash) return invalid("response_receipt_identity");

  const registry = centralResponseRegistrationsOf(board, manifest.scope);
  if (registry.status !== "ready") return registry;
  const record = registry.value.find(row => row.factId === receipt.registrationId);
  if (!record?.protocol) return invalid("response_receipt_registration");

  const { target, window, protocol } = record;
  if (window.comparison.kind === "unqualified" || window.comparison.registrationRef !== studyReference(receipt.manifestHash)
    || window.registeredAtSequence !== manifest.expectedSequence + 1 || window.measurementIds.length !== manifest.taskHashes.length
    || manifest.taskHashes.some((hash, i) => centralTaskMeasurementId(protocol, hash) !== window.measurementIds[i])) {
    return invalid("response_receipt_binding");
  }

  const projected = qualifyCentralResponseMembers({ board, target, measurementPolicy: protocol, windows: [window] });
  if (projected.status !== "ready") return projected;
  const history = projected.history[0]!;
  const unavailable = hasPendingCentralResponseAssignment(history) || isUnavailableCentralResponse(history);
  const heads = window.measurementIds.map(id => projected.members.get(id));
  return { status: "ready" as const, protocol, window, history, unavailable, heads, target };
}

/** One current revision per window. Forecast error is observed minus issued
 * gross, never a new observation. Task utility and token bills stay separate. */
export function reviewCentralResponseStudy(board: BoardState, receipt: CentralResponseReceipt, costs: CentralResponseCosts = {}) {
  const source = resolveCentralStudy(board, receipt);
  if (source.status !== "ready") return source;
  const { history, window, heads, target } = source;
  const maintenance = costs.maintenance ?? null;
  let learning: CentralResponseCost | null = null;
  if (maintenance && (!identity(maintenance.sourceRef) || !sequence(maintenance.tokens)
    || maintenance.sourceRef === costs.learning?.sourceRef)) return invalid("response_maintenance_binding");

  if (costs.learning) {
    const grant = board.centralLearningGrants?.find(item => item.grantId === window.grantId);
    if (!grant) return invalid("response_investment_binding");
    const projected = projectCentralStageCost({ ...costs.learning, grant });
    if (projected.status !== "ready") return projected;
    learning = projected.cost;
  }

  const members = heads.map((row, i) => ({ taskHash: receipt.manifest.taskHashes[i]!, measurementRef: row?.id ?? null,
    adoption: taskProvenance(row?.provenanceJson)?.adoption ?? null, state: row?.kind ?? "pending",
    reason: row?.kind === "unknown" ? row.reason : null }));
  const usage = { used: 0, unused: 0, unknown: 0 };
  for (const member of members) usage[member.adoption?.kind ?? "unknown"]++;

  const observedGross = history.outcome.kind === "paired_window"
    ? history.outcome.candidateUtility - history.outcome.baselineUtility : null;
  const prediction = receipt.manifest.prediction;
  return { status: "ready" as const, estimand: target.estimand, unitId: window.unitId, utilityUnit: target.utilityUnit,
    observedGross, members, usage, learning, maintenance, prediction, latestSequence: history.sequence,
    reason: history.outcome.kind === "unknown" ? history.outcome.reason : null,
    forecastError: prediction && observedGross !== null ? observedGross - prediction.mean : null };
}
