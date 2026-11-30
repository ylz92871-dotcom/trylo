import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { acquireFactLock, USER_FACTS_COMPACT_FILE, USER_FACTS_FILE, USER_FACTS_LOCK } from "./facts-file.js";
import { USER_LEDGER_FILE } from "./ledger-file.js";
import { USER_LEDGER_COMPACTION } from "./ledger-maintenance.js";
import { rotateUserLedgerGeneration } from "./ledger-generation.js";
import { USER_LEDGER_PROJECTION, USER_LEDGER_PROJECTION_TEMP } from "./ledger-projection.js";

/**
 * "删除全部用户学习数据"在 CLI 侧的那一半（B20）。
 *
 * 面板自己的删除只清 localStorage 与它自己的文件仓库；正式用户账在本目录下。
 * 两边不同时清，"删除全部"就是一句假话——用户看到清空了，`facts.ndjson` 里还留着
 * 他是谁。
 *
 * 在事实 writer 的同一把锁内逐个删除已知数据文件，保留目录与其他所有者的文件。
 * 锁由本次持有者释放，删除操作不能移除其他正在运行的 writer 的锁。
 *
 * 无用户内容的代次标记使已持有旧账快照的后台写入失效。
 */

export type MemoryDeleteResult =
  | { readonly ok: true; readonly removed: ReadonlyArray<string>; readonly absent: ReadonlyArray<string> }
  | { readonly ok: false; readonly reason: string };

export function deleteUserMemory(root: string): MemoryDeleteResult {
  const targets = [USER_FACTS_FILE, USER_LEDGER_FILE, USER_FACTS_COMPACT_FILE, USER_LEDGER_PROJECTION, USER_LEDGER_PROJECTION_TEMP, USER_LEDGER_COMPACTION];
  const removed: string[] = [], absent: string[] = [];

  try {
    mkdirSync(root, { recursive: true });
  } catch (error) {
    return { ok: false, reason: `delete_prepare_failed:${messageOf(error)}` };
  }

  const held = acquireFactLock(path.join(root, USER_FACTS_LOCK));
  if (!held.ok) return { ok: false, reason: "facts_locked" };

  try {
    rotateUserLedgerGeneration(root);
    for (const name of targets) {
      const file = path.join(root, name);
      if (!existsSync(file)) {
        absent.push(name);
        continue;
      }

      try {
        rmSync(file, { force: true });
        removed.push(name);
      } catch (error) {
        return { ok: false, reason: `delete_failed:${name}:${messageOf(error)}` };
      }
    }
    return { ok: true, removed, absent };
  } catch (error) {
    return { ok: false, reason: `delete_generation_failed:${messageOf(error)}` };
  } finally { held.release(); }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "unknown";
}
