import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SESSION_FORMAT_VERSION, type RuntimeFingerprint } from "../../ports/session.js";
import { createNdjsonSessionStore } from "./ndjson.js";
import { appendJournalLine, createJournalIo, truncateTornTail } from "./journal-io.js";

const FINGERPRINT: RuntimeFingerprint = {
  schemaVersion: SESSION_FORMAT_VERSION,
  providerId: "fixture",
  model: "m",
  toolCatalogHash: "h",
  workspaceId: "w",
};

/**
 * Windows-only regression: antivirus/indexers briefly open the journal without
 * write sharing, which makes openSync fail with EBUSY. The append must retry
 * through that window instead of marking the journal unwritable.
 */
test("append retries through a short Windows exclusive lock", { skip: process.platform !== "win32" }, async () => {
  const dir = mkdtempSync(join(os.tmpdir(), "trylo-journal-lock-"));
  const file = join(dir, "s.ndjson");
  const marker = join(dir, "locked.marker");
  const holder = spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      `$h=[IO.File]::Open('${file}','Open','Read','Read'); Set-Content -Path '${marker}' -Value '1'; Start-Sleep -Milliseconds 120; $h.Dispose()`,
    ],
    { stdio: "ignore" },
  );

  try {
    writeFileSync(file, "");
    const deadline = Date.now() + 5000;
    while (!existsSync(marker) && Date.now() < deadline) {
      await new Promise((resolve) => { setTimeout(resolve, 5); });
    }
    assert.equal(existsSync(marker), true, "lock holder must have opened the journal before the append starts");

    const io = createJournalIo({ path: file, lockPath: join(dir, "s.ndjson.lock") });
    const outcome = await appendJournalLine(io, "{\"hello\":true}\n");

    assert.deepEqual(outcome, { ok: true });
    assert.equal(readFileSync(file, "utf8"), "{\"hello\":true}\n");
  } finally {
    holder.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unwritable journal path reports a failure code instead of throwing", async () => {
  const dir = mkdtempSync(join(os.tmpdir(), "trylo-journal-dir-"));

  try {
    const io = createJournalIo({ path: dir, lockPath: join(dir, "s.ndjson.lock") });
    const outcome = await appendJournalLine(io, "{\"hello\":true}\n");

    assert.equal(outcome.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("truncateTornTail keeps complete lines and removes a partial tail across a chunk boundary", () => {
  const dir = mkdtempSync(join(os.tmpdir(), "trylo-journal-tail-"));
  const file = join(dir, "s.ndjson");

  try {
    const complete = "{\"line\":1}\n".repeat(8000);
    const torn = "{\"partial\":";
    writeFileSync(file, complete + torn);
    const io = createJournalIo({ path: file, lockPath: join(dir, "s.ndjson.lock") });

    assert.equal(truncateTornTail(io), true);
    assert.equal(readFileSync(file, "utf8"), complete);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a complete append advances the store so later records decode", async () => {
  const dir = mkdtempSync(join(os.tmpdir(), "trylo-journal-store-"));
  const file = join(dir, "sessions", "demo.ndjson");

  try {
    const store = createNdjsonSessionStore({ path: file });
    const started = await store.start({
      sessionId: "demo",
      createdAt: "2026-09-14T00:00:00.000Z",
      fingerprint: FINGERPRINT,
    });

    assert.equal(started.ok, true);
    const appended = await store.append({
      type: "turn_start", sessionId: "demo", turnId: "t1", at: "2026-09-14T00:00:01.000Z", payload: {},
    });

    assert.equal(appended.ok, true);
    const read = await store.read();

    assert.equal(read.ok, true);
    await store.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an externally planted torn tail is refused until explicitly repaired", async () => {
  const dir = mkdtempSync(join(os.tmpdir(), "trylo-journal-ext-"));
  const file = join(dir, "sessions", "demo.ndjson");

  try {
    const store = createNdjsonSessionStore({ path: file });
    const started = await store.start({
      sessionId: "demo",
      createdAt: "2026-09-14T00:00:00.000Z",
      fingerprint: FINGERPRINT,
    });

    assert.equal(started.ok, true);
    appendFileSync(file, "{\"foreign\":");
    const refused = await store.append({
      type: "turn_start", sessionId: "demo", turnId: "t1", at: "2026-09-14T00:00:01.000Z", payload: {},
    });

    assert.deepEqual(refused, { ok: false, code: "torn_tail_unrepaired" });
    const repaired = await store.repairTornTail();

    assert.equal(repaired.ok, true);
    await store.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});