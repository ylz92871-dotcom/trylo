import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const USER_LEDGER_GENERATION_FILE = "ledger-generation";

/** Rotation is serialized with ledger writes and privacy deletion. The marker contains no user content. */
export function readUserLedgerGeneration(root: string): string {
  try {
    const value = readFileSync(path.join(root, USER_LEDGER_GENERATION_FILE), "utf8");
    if (!/^[\da-f-]{36}$/u.test(value)) throw new Error("ledger_generation_invalid");
    return value;
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return "initial";
    throw error;
  }
}

export function rotateUserLedgerGeneration(root: string): void {
  writeFileSync(path.join(root, USER_LEDGER_GENERATION_FILE), randomUUID(), { encoding: "utf8", mode: 0o600 });
}
