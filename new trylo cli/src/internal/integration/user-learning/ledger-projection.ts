import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { editPolicyKey } from "../../learning/domains/user/artifact-edit.js";
import { explicitPolicyKey } from "../../learning/domains/user/explicit-policy.js";
import { decodeUserLedgerRecord, decodeUserLedgerValue } from "./ledger-codec.js";
import type { UserLearningRecord } from "../../learning/domains/user/scheduler-ports.js";

export const USER_LEDGER_PROJECTION = "ledger-online.json";
export const USER_LEDGER_PROJECTION_TEMP = "ledger-online.pending";


type Cursor = {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly tailHash: string;
};

// Verify the previous append boundary before replaying a growing file.
const ANCHOR_BYTES = 64;

type Projection = {
  readonly cursor: Cursor;
  readonly generation: string;
  readonly records: readonly UserLearningRecord[];
  readonly unreadable: number;
};

function key(record: UserLearningRecord): string | undefined {
  switch (record.record) {
    case "explicit_policy_change":
      return explicitPolicyKey(record.change);
    case "learning_version":
      return record.version.availability === "candidate" ? undefined : record.version.editContext === undefined
        ? `version:${record.version.scopeFingerprint}` : editPolicyKey(record.version.scopeFingerprint, record.version.editContext);
    case "policy_fielding":
      return `fielding:${record.fielding.scopeFingerprint}`;
    case "policy_feedback":
      return record.feedback.disposition === "pause"
        ? JSON.stringify(["pause", record.feedback.scopeFingerprint, [...record.feedback.ruleIds].sort()])
        : `feedback:${record.feedback.scopeFingerprint}`;
    default:
      return undefined;
  }
}

function projectionChecksum(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

function decodeProjection(file: string, generation: string): Projection | undefined {
  try {
    const envelope = JSON.parse(readFileSync(file, "utf8"));
    if (typeof envelope?.body !== "string" || projectionChecksum(envelope.body) !== envelope.checksum) return undefined;
    const value = JSON.parse(envelope.body);
    const cursor = value?.cursor;
    if (value?.generation !== generation || cursor === undefined || ![cursor.dev, cursor.ino, cursor.size, cursor.mtimeMs].every(Number.isFinite)
      || cursor.size < 0 || typeof cursor.tailHash !== "string"
      || !Number.isSafeInteger(value.unreadable) || value.unreadable < 0 || !Array.isArray(value.records)) return undefined;

    const records: UserLearningRecord[] = [];
    for (const entry of value.records) {
      const record = decodeUserLedgerValue(entry);
      if (record === undefined || key(record) === undefined) return undefined;
      records.push(record);
    }
    return { cursor, generation, records, unreadable: value.unreadable };
  } catch {
    // A projection can always be reconstructed from the canonical ledger.
    return undefined;
  }
}

function readBytes(file: string, offset: number, bytes: number): Buffer {
  const buffer = Buffer.allocUnsafe(bytes);
  const fd = openSync(file, "r");
  try {
    let consumed = 0;
    while (consumed < bytes) {
      const count = readSync(fd, buffer, consumed, bytes - consumed, offset + consumed);
      if (count === 0) throw new Error("ledger_changed_while_reading");
      consumed += count;
    }
    return buffer;
  } finally {
    closeSync(fd);
  }
}

function tailHash(file: string, size: number): string {
  const bytes = Math.min(ANCHOR_BYTES, size);
  return createHash("sha256").update(readBytes(file, size - bytes, bytes)).digest("hex");
}

/** Exact snapshots are lock-free. A caller supplying refresh holds the writer/delete lock. */
export function readUserLedgerProjection(root: string, ledger: string, generation: string,
  refresh: boolean): Pick<Projection, "records" | "unreadable"> | undefined {
  const current = statSync(ledger, { throwIfNoEntry: false });
  if (current === undefined) return { records: [], unreadable: 0 };

  const { dev, ino, size, mtimeMs } = current;
  const file = path.join(root, USER_LEDGER_PROJECTION);
  const previous = decodeProjection(file, generation);
  const sameLedger = previous !== undefined && previous.cursor.dev === dev && previous.cursor.ino === ino;
  if (sameLedger && previous.cursor.size === size && previous.cursor.mtimeMs === mtimeMs) return { records: previous.records, unreadable: previous.unreadable };
  if (!refresh) return undefined;

  const base = sameLedger && previous.cursor.size < size
    && tailHash(ledger, previous.cursor.size) === previous.cursor.tailHash ? previous : undefined;
  const offset = base?.cursor.size ?? 0;
  const records = new Map((base?.records ?? []).map(record => [key(record), record]));
  let unreadable = base?.unreadable ?? 0;

  for (const line of readBytes(ledger, offset, size - offset).toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    const record = decodeUserLedgerRecord(line);
    if (record === undefined) {
      unreadable += 1;
      continue;
    }
    const identity = key(record);
    if (identity === undefined) continue;
    records.delete(identity);
    records.set(identity, record);
  }

  const next = { cursor: { dev, ino, size, mtimeMs, tailHash: tailHash(ledger, size) }, generation, records: [...records.values()], unreadable };
  const body = JSON.stringify(next);
  const temporary = path.join(root, USER_LEDGER_PROJECTION_TEMP);
  writeFileSync(temporary, JSON.stringify({ body, checksum: projectionChecksum(body) }), { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, file);
  return { records: next.records, unreadable };
}
