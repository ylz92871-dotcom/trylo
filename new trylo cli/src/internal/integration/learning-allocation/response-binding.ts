import { fields, identity } from "../../validation/json-shape.js";
import { contentHashOf } from "../../learning/control/hash.js";
import type { TopicMeasurementSelector, TopicPairedMeasurement } from "../../learning/domains/shared/topics/empirical-model.js";
import type { CentralResponseWindow } from "./response-source.js";

export const isStudyHash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

const PREFIX = "central-task-study:v1:";
export const studyReference = (hash: string) => PREFIX + hash;

/** Use this same condition at offer preparation, assignment and measurement.
 * Bind a deployed version here. A policy assignment precedes its result. */
export function centralResponseStudyCondition(experiment: Pick<TopicMeasurementSelector, "experimentRef" | "experimentVersion">,
  controlsHash: string, deployedVersion?: string): string {
  const common = [PREFIX, experiment.experimentRef, experiment.experimentVersion, controlsHash];
  return contentHashOf(deployedVersion === undefined ? common : [...common, deployedVersion]);
}

/** WS1 currently keeps this addressing rule private inside createTopicMeasurementSource.
 * The integration contract exercises the real writer until it exports the rule. */
export function centralTaskMeasurementId(protocol: TopicMeasurementSelector, raw: string): string {
  const { scope, experimentRef, experimentVersion, conditionHash } = protocol;
  return "topic-measure:" + contentHashOf([scope, experimentRef, experimentVersion, conditionHash, raw]);
}

export type TaskAdoption = { readonly kind: "used"; readonly versionRef: string; readonly useRef: string }
  | { readonly kind: "unused" | "unknown" };

export function isTaskAdoption(value: unknown): value is TaskAdoption {
  return fields(value, ["kind"]) && (value.kind === "unused" || value.kind === "unknown")
    || fields(value, ["kind", "versionRef", "useRef"]) && value.kind === "used" && identity(value.versionRef) && identity(value.useRef);
}

export function adoptionMatches(contrast: CentralResponseWindow["comparison"], adoption: TaskAdoption): boolean {
  return contrast.kind !== "deployed_learning_vs_frozen_baseline" || adoption.kind === "used"
    && adoption.versionRef === contrast.resultRef && adoption.useRef === contrast.adoptionRef;
}

// WS1 validates the JSON and its hash before exposing this source-owned field.
export function taskProvenance(json: string | undefined) {
  if (json === undefined) return null;
  const value: unknown = JSON.parse(json);
  return fields(value, ["adoption", "taskHash"]) && isStudyHash(value.taskHash) && isTaskAdoption(value.adoption)
    ? { taskHash: value.taskHash, adoption: value.adoption } : null;
}

/** All revisions must belong to the same original task, not just the same
 * batch. Older registration refs have no manifest and keep their own semantics. */
export function studyBindingMatches(contrast: CentralResponseWindow["comparison"], originalId: string,
  row: TopicPairedMeasurement): boolean {
  if (contrast.kind === "unqualified" || !contrast.registrationRef.startsWith(PREFIX)) return true;
  const source = taskProvenance(row.provenanceJson);
  return isStudyHash(row.decisionBasisHash) && contrast.registrationRef === studyReference(row.decisionBasisHash)
    && row.sourceRef.startsWith("checker:") && source !== null && centralTaskMeasurementId(row, source.taskHash) === originalId
    && adoptionMatches(contrast, source.adoption);
}
