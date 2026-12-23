import { canonicalJson, contentHashOf } from "../../learning/control/hash.js";
import type { BoardState } from "../../learning/control/state.js";
import { fields, identity } from "../../validation/json-shape.js";
import type { TopicPairedOutcome } from "../learning-topics/measurement-source.js";
import type { CentralResponseReceipt } from "./response-study.js";
import { resolveCentralStudy } from "./response-review.js";
import { adoptionMatches, centralTaskMeasurementId, isTaskAdoption, type TaskAdoption } from "./response-binding.js";

type Arm = { readonly controlsHash: string; readonly taskHash: string; readonly utility: number | null };
/** Only the independent checker adapter supplies these two original arm
 * receipts. A non-use is eligible in a policy trial; missing acceptance is not. */
export type CentralTaskComparison = {
  readonly sourceRef: string;
  readonly baseline: Arm & { readonly versionRef: string };
  readonly candidate: Arm;
  readonly adoption: TaskAdoption;
  readonly fullStudyCost: number | null;
  /** Original WS1 raw name of the current head, not the Board fact ID. */
  readonly supersedes?: string;
};

type Result = { readonly status: "ready"; readonly value: TopicPairedOutcome } | { readonly status: "invalid"; readonly reason: string };
const invalid = (reason: string): Result => ({ status: "invalid", reason });

function validPair(pair: CentralTaskComparison) {
  const keys = ["controlsHash", "taskHash", "utility"];
  return fields(pair?.candidate, keys) && fields(pair.baseline, [...keys, "versionRef"])
    && identity(pair.sourceRef) && pair.sourceRef.startsWith("checker:") && isTaskAdoption(pair.adoption)
    && [pair.candidate.utility, pair.baseline.utility, pair.fullStudyCost].every(item => item === null || Number.isFinite(item))
    && (pair.fullStudyCost === null || pair.fullStudyCost >= 0)
    && (pair.supersedes === undefined || identity(pair.supersedes));
}

/** Return an outcome for the existing WS1 writer. This adapter owns neither
 * acceptance nor the Board append. The writer's normal idempotency still applies. */
export function buildCentralResponseFeedback(board: BoardState, receipt: CentralResponseReceipt, pair: CentralTaskComparison): Result {
  const source = resolveCentralStudy(board, receipt);
  if (source.status !== "ready") return source;
  if (source.unavailable || !validPair(pair)) return invalid("response_comparison_unavailable");

  const { protocol, window, heads } = source;
  const { baseline, candidate, sourceRef, adoption, fullStudyCost, supersedes } = pair;
  const { taskHash } = candidate;
  const index = receipt.manifest.taskHashes.indexOf(taskHash);
  if (index < 0 || baseline.taskHash !== taskHash || baseline.versionRef !== window.opportunity.baselineRef
    || candidate.controlsHash !== receipt.manifest.controlsHash || baseline.controlsHash !== candidate.controlsHash) {
    return invalid("response_comparison_incomparable");
  }

  if (!adoptionMatches(window.comparison, adoption)) {
    return invalid("response_deployment_unconfirmed");
  }
  if (board.tombstones.some(row => row.entityId === sourceRef || adoption.kind === "used"
    && (row.entityId === adoption.useRef || row.entityId === adoption.versionRef))) return invalid("response_comparison_withdrawn");

  const head = heads[index];
  if (head?.id !== (supersedes === undefined ? undefined : centralTaskMeasurementId(protocol, supersedes))) {
    return invalid("response_comparison_revision");
  }

  const measurementId = supersedes === undefined ? taskHash : contentHashOf([receipt.manifestHash, pair]);
  const { scope, experimentRef, experimentVersion, conditionHash, utilityUnit, deltaBounds } = protocol;
  const common = { scope, experimentRef, experimentVersion, conditionHash, utilityUnit, sourceRef, measurementId,
    decisionBasisHash: receipt.manifestHash, provenanceJson: canonicalJson({ taskHash, adoption }),
    ...(supersedes === undefined ? {} : { supersedes }) };
  if (candidate.utility === null || baseline.utility === null || fullStudyCost === null) {
    return { status: "ready", value: { ...common, kind: "unknown",
      reason: candidate.utility === null || baseline.utility === null ? "task_acceptance_missing" : "study_cost_unknown" } };
  }

  const delta = candidate.utility - baseline.utility;
  if (delta < deltaBounds.minimum || delta > deltaBounds.maximum) return invalid("response_comparison_bounds");
  return { status: "ready", value: { ...common, kind: "measured", baselineUtility: baseline.utility,
    candidateUtility: candidate.utility, fullStudyCost } };
}
