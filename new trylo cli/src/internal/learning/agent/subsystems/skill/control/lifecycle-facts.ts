import { fields, identity, sequence, text } from "../../../../../validation/json-shape.js";
import { contentHashOf } from "../../../../control/hash.js";
import type { RewardV2Draft, RewardV2Fact } from "../../../../reward/v2-facts.js";

export const SKILL_LIFECYCLE_VERSION = "hermes-source-lifecycle/v1";

export type SkillLifecycleBinding = {
  readonly issueId: string; readonly grantId: string; readonly jobId: string; readonly pendingRef: string;
};

export type SkillApprovalObservation = SkillLifecycleBinding & {
  readonly schemaVersion: 1; readonly kind: "native_approved"; readonly at: string;
  readonly payloadHash: string; readonly action: "create" | "edit" | "patch" | "write_file" | "remove_file";
  readonly name: string; readonly instructionHash: string | null;
};

export type SkillLoadObservation = SkillLifecycleBinding & {
  readonly schemaVersion: 1; readonly kind: "instruction_loaded"; readonly at: string;
  readonly approvalRef: string; readonly name: string; readonly instructionHash: string; readonly renderedContentHash: string;
  readonly sessionId: string; readonly turnId: string; readonly toolCallId: string;
  readonly transcriptSequence: number; readonly journalSequence: number;
};

const APPLICATION_VERSION = "hermes-source-lifecycle/v2";
const REVISION_VERSION = "hermes-source-lifecycle/v3";
const ALGORITHMS = { 1: SKILL_LIFECYCLE_VERSION, 2: APPLICATION_VERSION, 3: REVISION_VERSION };
const LIFECYCLE_ALGORITHMS = new Set(Object.values(ALGORITHMS));
const VERDICTS = ["independent_pass", "independent_failure", "comparison_improved", "comparison_regressed",
  "user_correction", "environment_mismatch", "procedure_failure"] as const;
export type SkillVerdict = typeof VERDICTS[number];

type FollowUp = SkillLifecycleBinding & {
  readonly schemaVersion: 2; readonly at: string; readonly name: string; readonly instructionHash: string;
  readonly evidenceRef: string;
};

export type SkillApplication = FollowUp & {
  readonly kind: "action_applied"; readonly loadRef: string; readonly sessionId: string; readonly turnId: string;
  readonly toolCallId: string; readonly actionSequence: number; readonly actionHash: string;
};

// A separate verdict can coexist with an earlier one. Only an explicit
// correction to that verdict's current head replaces it in the projection.
type Assessment = { readonly verdict: SkillVerdict; readonly supersedesRef?: never };
type Revision = { readonly verdict: SkillVerdict | "withdrawn"; readonly supersedesRef: string };
export type AssessmentDecision = Assessment | Revision;

export type SkillAssessment = Omit<FollowUp, "schemaVersion"> & {
  readonly kind: "application_assessed"; readonly applicationRef: string;
} & (
  | ({ readonly schemaVersion: 2 } & Assessment)
  | ({ readonly schemaVersion: 3 } & Revision)
);

export type SkillLifecycleObservation = SkillApprovalObservation | SkillLoadObservation | SkillApplication | SkillAssessment;

export type SkillLifecycleFact = { readonly fact: RewardV2Fact; readonly observation: SkillLifecycleObservation };

export function supersededAssessments(records: readonly SkillLifecycleFact[]) {
  return new Set(records.flatMap(({ observation }) => observation.schemaVersion === 3 ? [observation.supersedesRef] : []));
}

const BINDING_KEYS: readonly (keyof SkillLifecycleBinding)[] = ["issueId", "grantId", "jobId", "pendingRef"];
const BASE_KEYS = [...BINDING_KEYS, "schemaVersion", "kind", "at", "name", "instructionHash"];
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const instant = (value: unknown): value is string => typeof value === "string"
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value));
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** An additive domain-owned payload in the existing opaque RewardV2 extension.
 * An absent v1 payload in older Boards means unknown, never a negative outcome. */
export function isSkillLifecycleObservation(value: unknown): value is SkillLifecycleObservation {
  if (!record(value)) return false;

  if (value.schemaVersion === 2 || value.schemaVersion === 3) {
    if (!instant(value.at) || !text(value.name, 512) || !hash(value.instructionHash) || !identity(value.evidenceRef)
      || !BINDING_KEYS.every(key => identity(value[key]))) return false;

    if (value.schemaVersion === 2 && value.kind === "action_applied") {
      return fields(value, [...BASE_KEYS, "evidenceRef", "loadRef", "sessionId", "turnId", "toolCallId", "actionSequence", "actionHash"])
        && [value.loadRef, value.sessionId, value.turnId, value.toolCallId].every(identity)
        && sequence(value.actionSequence) && hash(value.actionHash);
    }
    const revision = value.schemaVersion === 3;
    return value.kind === "application_assessed"
      && fields(value, [...BASE_KEYS, "evidenceRef", "applicationRef", "verdict", ...(revision ? ["supersedesRef"] : [])])
      && identity(value.applicationRef) && (!revision || identity(value.supersedesRef))
      && ((revision && value.verdict === "withdrawn") || VERDICTS.some(verdict => verdict === value.verdict));
  }
  const approved = value.kind === "native_approved";
  const keys = approved ? [...BASE_KEYS, "payloadHash", "action"]
    : [...BASE_KEYS, "approvalRef", "renderedContentHash", "sessionId", "turnId", "toolCallId", "transcriptSequence", "journalSequence"];
  if (!fields(value, keys) || value.schemaVersion !== 1 || !instant(value.at) || !text(value.name, 512)
    || !BINDING_KEYS.every(key => identity(value[key])) || typeof value.pendingRef !== "string"
    || !value.pendingRef.startsWith("hermes-pending:skills:") || value.pendingRef.length <= "hermes-pending:skills:".length) return false;

  if (approved) return typeof value.action === "string" && typeof value.payloadHash === "string" && /^sha256:[a-f0-9]{64}$/.test(value.payloadHash)
    && ["create", "edit", "patch", "write_file", "remove_file"].includes(value.action)
    && (value.instructionHash === null || hash(value.instructionHash) && ["create", "edit", "patch"].includes(value.action));

  return value.kind === "instruction_loaded" && hash(value.instructionHash) && hash(value.renderedContentHash)
    && [value.approvalRef, value.sessionId, value.turnId, value.toolCallId].every(identity)
    && sequence(value.transcriptSequence) && sequence(value.journalSequence);
}

export function skillLifecycleDraft(scope: string, observation: SkillLifecycleObservation): RewardV2Draft | undefined {
  if (!identity(scope) || !isSkillLifecycleObservation(observation)) return undefined;
  return { id: `hermes-lifecycle:${contentHashOf([scope, observation])}`, scope,
    algorithmVersion: ALGORITHMS[observation.schemaVersion],
    kind: "feedback", payloadJson: JSON.stringify(observation) };
}

/** The parent is always a prior immutable fact, never the latest skill by name. */
export function skillParentRef(row: SkillLifecycleObservation): string | undefined {
  switch (row.kind) {
    case "native_approved": return undefined;
    case "instruction_loaded": return row.approvalRef;
    case "action_applied": return row.loadRef;
    case "application_assessed": return row.applicationRef;
  }
}

function follows(row: SkillLifecycleObservation, parent: SkillLifecycleObservation): boolean {
  if (row.name !== parent.name || row.instructionHash !== parent.instructionHash
    || BINDING_KEYS.some(key => row[key] !== parent[key]) || Date.parse(row.at) < Date.parse(parent.at)) return false;
  switch (row.kind) {
    case "native_approved": return false;
    case "instruction_loaded": return parent.kind === "native_approved" && Date.parse(row.at) > Date.parse(parent.at);
    case "action_applied": return parent.kind === "instruction_loaded" && row.sessionId === parent.sessionId
      && row.turnId === parent.turnId && row.actionSequence > parent.transcriptSequence;
    case "application_assessed": return parent.kind === "action_applied";
  }
}

export function readSkillLifecycleFacts(facts: readonly RewardV2Fact[], scope: string):
  { readonly status: "ready"; readonly records: readonly SkillLifecycleFact[] } | { readonly status: "invalid"; readonly reason: string } {
  const records = new Map<string, SkillLifecycleFact>();
  const evidence = new Set<string>(), actions = new Set<string>(), superseded = new Set<string>();

  for (const fact of facts) {
    if (fact.scope !== scope || !LIFECYCLE_ALGORITHMS.has(fact.algorithmVersion)) continue;

    let raw: unknown;
    try { raw = JSON.parse(fact.payloadJson); }
    catch { return { status: "invalid", reason: "hermes_lifecycle_payload" }; }

    if (!isSkillLifecycleObservation(raw)) return { status: "invalid", reason: "hermes_lifecycle_payload" };
    const expected = skillLifecycleDraft(scope, raw);
    if (expected?.id !== fact.id || expected.algorithmVersion !== fact.algorithmVersion || fact.kind !== "feedback" || records.has(fact.id)) {
      return { status: "invalid", reason: "hermes_lifecycle_identity" };
    }

    const ref = skillParentRef(raw);
    if (ref !== undefined) {
      const parent = records.get(ref);
      if (!parent || parent.fact.sequence >= fact.sequence || !follows(raw, parent.observation)) {
        return { status: "invalid", reason: "hermes_lifecycle_load_binding" };
      }
    }
    if (raw.schemaVersion === 3) {
      const target = records.get(raw.supersedesRef);
      if (target?.observation.kind !== "application_assessed" || target.observation.applicationRef !== raw.applicationRef
        || target.fact.sequence >= fact.sequence || target.observation.at > raw.at || superseded.has(raw.supersedesRef)) {
        return { status: "invalid", reason: "hermes_lifecycle_revision_binding" };
      }
      superseded.add(raw.supersedesRef);
    }
    if (raw.schemaVersion !== 1) {
      if (evidence.has(raw.evidenceRef)) return { status: "invalid", reason: "hermes_lifecycle_evidence_conflict" };
      evidence.add(raw.evidenceRef);
      if (raw.kind === "action_applied") {
        const key = JSON.stringify([raw.sessionId, raw.turnId, raw.actionSequence]);
        if (actions.has(key)) return { status: "invalid", reason: "hermes_lifecycle_action_conflict" };
        actions.add(key);
      }
    }
    records.set(fact.id, { fact, observation: raw });
  }

  return { status: "ready", records: [...records.values()] };
}
