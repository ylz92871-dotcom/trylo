import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { testScratchPath } from "../../testing/scratch.js";
import type { UserLearningRecord } from "../../learning/domains/user/scheduler-ports.js";
import { createFileLedgerPort, USER_LEDGER_FILE } from "./ledger-file.js";
import { deleteUserMemory } from "./memory-delete.js";

const signal: UserLearningRecord = { record: "signal", signal: "steer", eventId: "legacy", at: 1_700_000_000_000 };

function workspace() {
  return mkdtempSync(testScratchPath("user-ledger-offline-"));
}

test("a pending writer cannot put observations back after delete, including after creating new data", () => {
  const root = workspace();
  try {
    const writer = createFileLedgerPort(root);
    const original = writer.read();
    assert.ok(original.ok);
    assert.equal(writer.append([signal], original.generation).ok, true);
    assert.equal(deleteUserMemory(root).ok, true);

    const next = createFileLedgerPort(root);
    const fresh = next.read();
    assert.ok(fresh.ok);
    assert.equal(next.append([{ ...signal, eventId: "new" }], fresh.generation).ok, true);

    assert.equal(writer.append([signal], original.generation).ok, false);
    const bytes = readFileSync(path.join(root, USER_LEDGER_FILE), "utf8");
    assert.doesNotMatch(bytes, /legacy/u);
    assert.match(bytes, /new/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a v1 ledger survives online projection, incremental replay, projection recovery and deletion", () => {
  const root = workspace();
  try {
    const ledger = path.join(root, USER_LEDGER_FILE);
    writeFileSync(ledger, JSON.stringify({ ...signal, formatVersion: 1 }) + "\n");
    const first = createFileLedgerPort(root);
    assert.ok(first.readOnline);
    const old = first.readOnline();
    assert.ok(old.ok);
    assert.equal(old.unreadable, 0);
    assert.equal(first.append([{ ...signal, eventId: "appended" }], old.generation).ok, true);
    assert.equal(createFileLedgerPort(root).readOnline?.().ok, true);

    const projection = path.join(root, "ledger-online.json");
    assert.equal(existsSync(projection), true);
    writeFileSync(projection, "corrupt derived index");
    assert.equal(createFileLedgerPort(root).readOnline?.().ok, true);
    assert.doesNotMatch(readFileSync(projection, "utf8"), /corrupt derived index/u);

    const deleted = deleteUserMemory(root);
    assert.ok(deleted.ok);
    assert.equal(existsSync(projection), false);
    const restarted = createFileLedgerPort(root).read();
    assert.ok(restarted.ok);
    assert.deepEqual(restarted.records, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
