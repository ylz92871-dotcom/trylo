import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  USER_LEDGER_APPEND_CONFLICT,
  replayedUserWrite,
  type LedgerPort,
  type LedgerReadResult,
  type LedgerWriteResult,
  type UserLearningRecord,
} from "../../learning/domains/user/scheduler-ports.js";
import { artifactOriginKey, editPolicyKey } from "../../learning/domains/user/artifact-edit.js";
import { decodeUserLedgerRecord } from "./ledger-codec.js";
import { acquireFactLock, USER_FACTS_LOCK } from "./facts-file.js";
import { readUserLedgerGeneration } from "./ledger-generation.js";
import { readUserLedgerProjection } from "./ledger-projection.js";

/**
 * 本地账本：一份追加型 `ndjson`。
 *
 * 放在 `integration/**` 而不是 `learning/**`，理由与 `integration/method/board-writer.ts`
 * 逐字相同：学习层不得 import `node:fs`（`learning/io-boundary.test.ts` 会把任何一条
 * `node:fs` 判红），而「这条记录落在磁盘上」不是学习层的知识。学习层只持有
 * `LedgerPort` 这个形状，实现由组合层借出——这正是 UE-1 那份 seam 的兑现处。
 *
 * 三条与 `learning-sink.ts`（方法子系统的落点）同源的纪律：
 *
 *  - **追加。** 写失败以类型化结果告知调用者，后者继续用户任务并记录降级原因。
 *  - **目录惰性建。** 开关没开时这个端口根本不会被构造；构造了也只有第一次真的写
 *    才建目录——于是「开了学习但这一轮什么都没发生」在磁盘上不留任何东西。
 *  - **读不到不是错误，读不懂才是。** 文件不存在 ⇒ 空账（关着的时候本来就没有）；
 *    有行但解不成记录 ⇒ 记 `unreadable` 计数并由调用方上报降级，**不当成空账**
 *    ——把读不懂的账当成空账，会让子系统在一个它并不理解的状态上继续做决定。
 */

export const USER_LEDGER_FILE = "ledger.ndjson";

/**
 * 后台语义学习读取近期事件并保留被长期版本引用的材料。在线投放使用独立的可重建投影。
 */
export const LEDGER_TAIL_RECORDS = 500;

export function createFileLedgerPort(root: string): LedgerPort {
  const file = path.join(root, USER_LEDGER_FILE);
  const lock = path.join(root, USER_FACTS_LOCK);

  function read(): LedgerReadResult {
    try {
      const generation = readUserLedgerGeneration(root);
      const result = readLedger(file);
      if (!result.ok) return result;
      return generation === readUserLedgerGeneration(root)
        ? { ...result, generation }
        : { ok: false, reason: "ledger_generation_changed" };
    } catch (error) {
      return { ok: false, reason: `ledger_read_failed:${messageOf(error)}` };
    }
  }

  function readOnline(): LedgerReadResult {
    try {
      const generation = readUserLedgerGeneration(root);
      const current = readUserLedgerProjection(root, file, generation, false);
      // The snapshot is bound to this generation. Dispatch and writes check
      // it again before using data that could have been deleted in the meantime.
      if (current !== undefined) return { ok: true, ...current, generation };
      const held = acquireFactLock(lock);
      if (!held.ok) return { ok: false, reason: "ledger_locked" };

      try {
        const lockedGeneration = readUserLedgerGeneration(root);
        const refreshed = readUserLedgerProjection(root, file, lockedGeneration, true);
        return refreshed === undefined ? { ok: false, reason: "ledger_projection_unavailable" }
          : { ok: true, ...refreshed, generation: lockedGeneration };
      } finally {
        held.release();
      }
    } catch (error) {
      return { ok: false, reason: `ledger_projection_failed:${messageOf(error)}` };
    }
  }

  return {
    read,
    readOnline,
    isCurrent(generation) {
      try {
        return readUserLedgerGeneration(root) === generation;
      } catch {
        return false;
      }
    },
    append(records, generation, accepts) {
      if (records.length === 0) return { ok: true, appended: 0 };

      try {
        mkdirSync(root, { recursive: true });
        const held = acquireFactLock(lock);
        if (!held.ok) return { ok: false, reason: "ledger_locked" };

        try {
          if (generation !== undefined && generation !== readUserLedgerGeneration(root)) {
            return { ok: false, reason: "ledger_generation_changed" };
          }
          // A replay must not resurrect a revoked default, even outside the event tail.
          // Ordinary observations and policy selection keep the incremental path.
          if (records.some(row => row.record === "explicit_policy_change")) {
            const history = readUserLedgerRows(file);
            if (!history.ok) return history;
            if (replayedUserWrite(records, history.records)) return { ok: true, appended: 0 };
          }
          // Concurrent observers can prepare from the same old snapshot. Compare
          // with the actual latest exposure under the existing lock, not a cached turn.
          if (records[0]?.record === "policy_fielding") {
            const snapshot = readUserLedgerProjection(root, file, generation ?? readUserLedgerGeneration(root), true);
            if (snapshot === undefined) return { ok: false, reason: "ledger_projection_unavailable" };
            if (replayedUserWrite(records, snapshot.records)) return { ok: true, appended: 0 };
          }
          if (accepts !== undefined) {
            const current = readLedger(file);
            if (!current.ok) return current;
            if (current.unreadable > 0 || !accepts(current.records)) return { ok: false, reason: USER_LEDGER_APPEND_CONFLICT };
          }

          appendFileSync(file, records.map(encodeUserLedgerRecord).join(""), { encoding: "utf8", mode: 0o600 });
          return { ok: true, appended: records.length };
        } finally {
          held.release();
        }
      } catch (error) {
        return { ok: false, reason: `ledger_write_failed:${messageOf(error)}` };
      }
    },
  };
}

export function encodeUserLedgerRecord(record: UserLearningRecord): string {
  return `${JSON.stringify(record)}\n`;
}

export function readUserLedgerRows(file: string): LedgerReadResult {
  let raw: string;

  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    const code = codeOf(error);
    // 没有账 = 空账。任何别的读失败都是「读不到」，由调用方 fail closed。
    return code === "ENOENT" ? { ok: true, records: [], unreadable: 0 } : { ok: false, reason: code ?? "read_failed" };
  }

  const lines = raw.split("\n").filter((line) => line.trim().length > 0);
  const records: UserLearningRecord[] = [];
  let unreadable = 0;

  for (const line of lines) {
    const decoded = decodeUserLedgerRecord(line);
    if (decoded === undefined) {
      unreadable += 1;
      continue;
    }
    records.push(decoded);
  }

  return { ok: true, records, unreadable };
}

function readLedger(file: string): LedgerReadResult {
  const read = readUserLedgerRows(file);
  if (!read.ok) return read;
  const { records, unreadable } = read;

  // Preserve immutable learned heads and their provenance outside the rolling event tail.
  // Retention/deletion still belongs to the existing user-memory lifecycle, not to central funding.
  const heads = new Map<string, UserLearningRecord>();

  for (const item of records) {
    if (item.record === "artifact_origin") heads.set(artifactOriginKey(item.origin), item);
    if (item.record === "learning_version") heads.set(item.version.editContext === undefined
      ? `version:${item.version.scopeFingerprint}:${item.version.availability ?? "ready"}`
      : editPolicyKey(item.version.scopeFingerprint, item.version.editContext), item);
    if (item.record === "learning_progress") {
      heads.set(`progress:${item.progress.questionRef}`, item);
      if (item.progress.workRef !== undefined) heads.set(`progress-work:${item.progress.workRef}`, item);
    }
    if (item.record === "policy_fielding") heads.set(`fielding:${item.fielding.scopeFingerprint}`, item);
  }

  const retained = new Set<UserLearningRecord>([...records.slice(-LEDGER_TAIL_RECORDS), ...heads.values()]);
  const referencedVersions = new Set(records.flatMap(item => item.record === "policy_feedback" ? [item.feedback.versionId]
    : item.record === "policy_fielding" && retained.has(item) ? [item.fielding.versionId] : []));

  for (const item of records) if (item.record === "learning_version" && referencedVersions.has(item.version.versionId)) retained.add(item);

  const evidenceIds = new Set([...retained].flatMap(item => item.record === "learning_version" ? item.version.evidenceIds
    : item.record === "policy_feedback" && item.feedback.sourceEvidenceId !== undefined ? [item.feedback.sourceEvidenceId] : []));
  const feedbackReceiptIds = new Set(records.flatMap(item => item.record === "policy_feedback" ? [item.feedback.receiptId] : []));

  for (const item of records) {
    if (item.record === "evidence" && evidenceIds.has(item.evidence.id) || item.record === "policy_feedback"
      || item.record === "policy_fielding" && feedbackReceiptIds.has(item.fielding.receiptId)) retained.add(item);
  }

  return { ok: true, records: records.filter(item => retained.has(item)), unreadable };
}

function codeOf(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

function messageOf(error: unknown): string {
  return codeOf(error) ?? (error instanceof Error ? error.message : "unknown");
}

/** 写成一行给用户的降级提示。与 `learning-sink.ts` 的口径一致：码优先。 */
export function ledgerDegradation(result: LedgerReadResult | LedgerWriteResult): string | undefined {
  return result.ok ? undefined : `user_learning_ledger:${result.reason}`;
}
