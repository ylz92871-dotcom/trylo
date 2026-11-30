import { existsSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ARTIFACT_TRIAL_MS, artifactOriginKey, editPolicyKey } from "../../learning/domains/user/artifact-edit.js";
import type { UserLearningRecord } from "../../learning/domains/user/scheduler-ports.js";
import { acquireFactLock, USER_FACTS_LOCK } from "./facts-file.js";
import { encodeUserLedgerRecord, readUserLedgerRows, USER_LEDGER_FILE } from "./ledger-file.js";

export const USER_LEDGER_COMPACTION = "ledger-compaction.pending";

/** Run from the learning owner or explicit maintenance. The same writer lock
 * serializes retention with privacy deletion and concurrent evidence writes. */
export function compactArtifactHistory(root: string, now: number): { readonly ok: true; readonly removed: number } | { readonly ok: false; readonly reason: string } {
  const file = path.join(root, USER_LEDGER_FILE);
  if (!existsSync(file)) return { ok: true, removed: 0 };

  try {
    const held = acquireFactLock(path.join(root, USER_FACTS_LOCK));
    if (!held.ok) return { ok: false, reason: "ledger_locked" };
    try {
      const rows = readUserLedgerRows(file);
      if (!rows.ok) return rows;
      if (rows.unreadable > 0) return { ok: false, reason: "ledger_unreadable" };

      const heads = new Map<string, UserLearningRecord>();
      for (const row of rows.records) {
        if (row.record === "learning_version" && row.version.editContext !== undefined) {
          heads.set(editPolicyKey(row.version.scopeFingerprint, row.version.editContext), row);
        }
        if (row.record === "artifact_origin") {
          heads.set(artifactOriginKey(row.origin), row);
        }
      }

      const active = new Set(heads.values());
      const editVersions = new Set<string>();
      const retainedVersions = new Set<string>();
      const retainedEvidence = new Set<string>();
      for (const row of rows.records) {
        if (row.record !== "learning_version" || row.version.editContext === undefined) continue;
        editVersions.add(row.version.versionId);
        if (!active.has(row) || row.version.editContext.expiresAt <= now) continue;
        retainedVersions.add(row.version.versionId);
        for (const id of row.version.evidenceIds) retainedEvidence.add(id);
      }

      const retained = rows.records.filter(row => {
        if (row.record === "artifact_origin") return active.has(row) && row.origin.at + ARTIFACT_TRIAL_MS > now;
        if (row.record === "evidence" && row.evidence.source.artifactEdit !== undefined) return retainedEvidence.has(row.evidence.id);
        const version = row.record === "learning_version" ? row.version.versionId
          : row.record === "policy_fielding" ? row.fielding.versionId
          : row.record === "policy_feedback" ? row.feedback.versionId : undefined;
        return version === undefined || !editVersions.has(version) || retainedVersions.has(version);
      });
      const removed = rows.records.length - retained.length;
      if (removed > 0) {
        const temporary = path.join(root, USER_LEDGER_COMPACTION);
        writeFileSync(temporary, retained.map(encodeUserLedgerRecord).join(""), { encoding: "utf8", mode: 0o600 });
        renameSync(temporary, file);
      }
      return { ok: true, removed };
    } finally {
      held.release();
    }
  } catch (error) {
    return { ok: false, reason: `ledger_compaction_failed:${error instanceof Error ? error.message : "unknown"}` };
  }
}
