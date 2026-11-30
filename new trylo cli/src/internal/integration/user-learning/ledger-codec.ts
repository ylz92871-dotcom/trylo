import { OUTCOME_SIGNALS, RECEIPT_REASONS } from "../../learning/domains/user/contracts.js";
import { isArtifactEditSource } from "../../learning/domains/user/artifact-edit.js";
import { STRONG_SIGNALS, type UserLearningRecord } from "../../learning/domains/user/scheduler-ports.js";
import { isUserCycleRecord } from "../../learning/domains/user/learning-cycle-codec.js";

const RECORD_KINDS = new Set(["evidence", "signal", "policy", "receipt", "observation"]);

/**
 * 一行 → 一条记录（E0：全分支完整解码）。
 *
 * 每个 `record` 分支校验其必需字段、枚举、数组与有限数字；坏行返回
 * `undefined` 由调用方计 `unreadable` 并降级上报，永不把伪合法对象送进
 * reducer（F08/U07）。未知 `formatVersion` 显式拒绝，不按空档。
 *
 * 写进这份文件的只有本模块自己；未知键允许保留（前向兼容），但已知
 * 必需字段缺一不可。判别键 `record` 之外的形状权威仍在
 * `learning/domains/user/contracts.ts` 与 `scheduler-ports.ts`，
 * 这里只做读边界的运行时守卫，不另立第二份语义。
 */
export function decodeUserLedgerRecord(line: string): UserLearningRecord | undefined {
  try {
    return decodeUserLedgerValue(JSON.parse(line) as unknown);
  } catch {
    return undefined;
  }
}

export function decodeUserLedgerValue(parsed: unknown): UserLearningRecord | undefined {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }

  const fields = parsed as Record<string, unknown>;
  if (fields["formatVersion"] !== undefined && fields["formatVersion"] !== 1) {
    return undefined;
  }

  if (isUserCycleRecord(parsed)) return parsed;

  const kind = fields["record"];
  if (typeof kind !== "string" || !RECORD_KINDS.has(kind)) {
    return undefined;
  }

  if (kind === "evidence") {
    return isEvidenceShape(fields["evidence"]) ? (parsed as UserLearningRecord) : undefined;
  }

  if (kind === "signal") {
    return isSignalShape(fields) ? (parsed as UserLearningRecord) : undefined;
  }

  if (kind === "policy") {
    return isPolicyShape(fields) ? (parsed as UserLearningRecord) : undefined;
  }

  if (kind === "receipt") {
    return isReceiptShape(fields["receipt"]) ? (parsed as UserLearningRecord) : undefined;
  }

  return isObservationShape(fields["observation"]) ? (parsed as UserLearningRecord) : undefined;
}

const EVIDENCE_EVENT_KINDS: ReadonlySet<string> = new Set([
  "explicit_statement",
  "correction",
  "choice",
  "approval",
  "rejection",
  "override",
  "intervention",
]);

const EVIDENCE_DURABILITY: ReadonlySet<string> = new Set([
  "task_local",
  "session_local",
  "long_term_candidate",
  "authoritative_long_term",
]);

const USER_SIGNAL_KINDS: ReadonlySet<string> = new Set([
  "task_requirement",
  "task_override",
  "collaboration_preference",
  "correction",
  "cognition_answer",
  "impact_resolution",
]);

const INFORMEDNESS_STAGES: ReadonlySet<string> = new Set([
  "pre_task",
  "in_task",
  "post_execution",
  "post_outcome",
  "unknown",
]);

const SCOPE_NARROWNESS: ReadonlySet<string> = new Set(["narrow", "medium", "broad"]);

const STRONG_SIGNAL_SET: ReadonlySet<string> = new Set(STRONG_SIGNALS);

const RECEIPT_REASON_SET: ReadonlySet<string> = new Set(RECEIPT_REASONS);

const OUTCOME_SIGNAL_SET: ReadonlySet<string> = new Set(OUTCOME_SIGNALS);

const OUTCOME_ATTRIBUTION: ReadonlySet<string> = new Set(["direct", "partial", "unknown"]);

const REVOKE_ACTIONS: ReadonlySet<string> = new Set([
  "this_time_only",
  "change_scope",
  "pause",
  "retract",
]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isStringArray(value: unknown): value is ReadonlyArray<string> {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEvidenceShape(value: unknown): boolean {
  if (!isRecordObject(value)) {
    return false;
  }

  if (!isNonEmptyString(value["id"]) || typeof value["rawText"] !== "string" || !isNonEmptyString(value["textHash"])) {
    return false;
  }

  const claim = value["claim"];
  if (!(typeof claim === "string" || claim === null)) {
    return false;
  }

  if (typeof value["eventKind"] !== "string" || !EVIDENCE_EVENT_KINDS.has(value["eventKind"])) {
    return false;
  }

  if (typeof value["durability"] !== "string" || !EVIDENCE_DURABILITY.has(value["durability"])) {
    return false;
  }

  if (typeof value["signalKind"] !== "string" || !USER_SIGNAL_KINDS.has(value["signalKind"])) {
    return false;
  }

  if (!isFiveQuestions(value["answers"])) {
    return false;
  }

  if (!isRecordObject(value["source"]) || !isNonEmptyString(value["source"]["sessionId"])) {
    return false;
  }

  const source = value["source"];
  if (source.artifactEdit !== undefined && !isArtifactEditSource(source.artifactEdit)) return false;

  for (const key of ["taskId", "turnId", "actionId", "traceId", "workspaceId"] as const) {
    if (!isOptionalString(source[key])) {
      return false;
    }
  }

  return isNonEmptyString(value["sourceHash"]) && isFiniteNumber(value["createdAt"]);
}

function isFiveQuestions(value: unknown): boolean {
  if (!isRecordObject(value)) {
    return false;
  }

  const semantic = value["semantic"];
  const relevance = value["relevance"];

  if (!((typeof semantic === "number" && Number.isFinite(semantic)) || semantic === null)) {
    return false;
  }

  if (!((typeof relevance === "number" && Number.isFinite(relevance)) || relevance === null)) {
    return false;
  }

  const informed = value["contextInformedness"];
  if (!(informed === null || (typeof informed === "string" && INFORMEDNESS_STAGES.has(informed)))) {
    return false;
  }

  const governance = value["governance"];
  if (!(governance === null || governance === 1 || governance === 2 || governance === 3 || governance === 4)) {
    return false;
  }

  const narrow = value["scopeNarrowness"];

  return narrow === null || (typeof narrow === "string" && SCOPE_NARROWNESS.has(narrow));
}

function isSignalShape(fields: Record<string, unknown>): boolean {
  return (
    typeof fields["signal"] === "string" &&
    STRONG_SIGNAL_SET.has(fields["signal"]) &&
    isNonEmptyString(fields["eventId"]) &&
    isFiniteNumber(fields["at"]) &&
    isOptionalString(fields["sessionId"]) &&
    isOptionalString(fields["turnId"])
  );
}

function isPolicyShape(fields: Record<string, unknown>): boolean {
  return (
    typeof fields["adopted"] === "boolean" &&
    isStringArray(fields["ruleIds"]) &&
    isFiniteNumber(fields["matched"]) &&
    isFiniteNumber(fields["chars"]) &&
    isNonEmptyString(fields["scopeFingerprint"]) &&
    isNonEmptyString(fields["bundleChecksum"]) &&
    isOptionalString(fields["turnId"]) &&
    isFiniteNumber(fields["at"])
  );
}

function isReceiptShape(value: unknown): boolean {
  if (!isRecordObject(value)) {
    return false;
  }

  if (!isNonEmptyString(value["id"]) || !isNonEmptyString(value["commitmentId"])) {
    return false;
  }

  if (!isFiniteNumber(value["commitmentVersion"]) || !isNonEmptyString(value["dedupeKey"])) {
    return false;
  }

  if (typeof value["reason"] !== "string" || !RECEIPT_REASON_SET.has(value["reason"])) {
    return false;
  }

  if (!isNonEmptyString(value["scopeLabel"]) || typeof value["effectSummary"] !== "string") {
    return false;
  }

  if (
    !Array.isArray(value["revokeActions"]) ||
    !value["revokeActions"].every((item) => typeof item === "string" && REVOKE_ACTIONS.has(item))
  ) {
    return false;
  }

  return typeof value["message"] === "string" && isFiniteNumber(value["createdAt"]);
}

function isObservationShape(value: unknown): boolean {
  if (!isRecordObject(value)) {
    return false;
  }

  if (!isNonEmptyString(value["id"]) || !isNonEmptyString(value["commitmentId"])) {
    return false;
  }

  if (!isOptionalString(value["traceId"])) {
    return false;
  }

  return (
    typeof value["signal"] === "string" &&
    OUTCOME_SIGNAL_SET.has(value["signal"]) &&
    typeof value["attribution"] === "string" &&
    OUTCOME_ATTRIBUTION.has(value["attribution"]) &&
    isFiniteNumber(value["createdAt"])
  );
}
