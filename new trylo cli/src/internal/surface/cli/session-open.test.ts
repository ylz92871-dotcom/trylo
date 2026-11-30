import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { encodeLine } from "../../adapters/session-store/ndjson.js";
import { testScratchPath } from "../../testing/scratch.js";
import type { SessionRecord } from "../../ports/session.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SESSION_FORMAT_VERSION, type RuntimeFingerprint } from "../../ports/session.js";
import type { CliContext } from "./context.js";
import { openSession } from "./session-open.js";
import { sessionPath, sessionsDir } from "./session-paths.js";

/**
 * D5 P2-1: `--resume` 失败的提示语必须分场景。
 *
 * `missing_session`（会根本不存在）指路 `trylo session list`；删锁提示只属于
 * 真实的 `lock_conflict`。一刀切的文案让前一种场景的用户去删一个不存在的锁。
 */

const PRINT: RuntimeFingerprint = {
  schemaVersion: SESSION_FORMAT_VERSION,
  providerId: "fixture",
  model: "m",
  toolCatalogHash: "h",
  workspaceId: "w",
};

function ctxFor(homeDir: string): CliContext {
  return {
    env: {},
    homeDir,
    cwd: homeDir,
    nodeVersion: "v22.0.0",
    stdinIsTty: false,
    readFile: () => undefined,
    isDirectory: () => true,
    readDir: () => [],
    writeFile: () => true,
    readStdin: async () => "",
    readLine: async () => undefined,
    readSecret: async () => undefined,
    stdout: () => {},
    stderr: () => {},
    now: () => 0,
    newId: (prefix) => `${prefix}-1`,
  };
}

function failureOf(opened: Awaited<ReturnType<typeof openSession>>): { message: string; hint: string } {
  assert.equal(opened.kind, "failed", `expected a failure, got ${opened.kind}`);
  if (opened.kind !== "failed") {
    throw new Error("unreachable");
  }
  return { message: opened.failure.message, hint: opened.failure.hint };
}

test("D5: resuming a missing session points at `trylo session list`, not at a lock file", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "trylo-resume-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const failure = failureOf(await openSession(ctxFor(home), { message: [], readStdin: false, resume: "nope" }, PRINT));
  assert.match(failure.message, /cannot resume session nope: missing_session/);
  assert.match(failure.hint, /trylo session list/);
  assert.equal(failure.hint.includes(".lock"), false, "there is no lock file in this scenario");
});

test("D5: a real lock conflict keeps the stale-lock hint", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "trylo-resume-"));

  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(sessionsDir(home, {}), { recursive: true });
  // 先有 journal 再有锁：attach 越过 missing_session，倒在 acquireLock。
  writeFileSync(sessionPath(home, {}, "busy"), "{}\n");
  writeFileSync(`${sessionPath(home, {}, "busy")}.lock`, `${process.pid}\n`);
  const failure = failureOf(await openSession(ctxFor(home), { message: [], readStdin: false, resume: "busy" }, PRINT));

  assert.match(failure.message, /cannot resume session busy: lock_conflict/);
  assert.match(failure.hint, /\.lock/);
});


for (const torn of [false, true]) test(`resume uses a single validated snapshot with torn tail ${torn}`, async (t) => {
  const home = mkdtempSync(testScratchPath("resume-snapshot-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = sessionPath(home, {}, "single-snapshot");
  mkdirSync(sessionsDir(home, {}), { recursive: true });
  const records: SessionRecord[] = [
    { formatVersion: "1", sequence: 0, type: "session_start", sessionId: "single-snapshot", at: "2026-11-28T00:00:00Z", payload: { fingerprint: { ...PRINT } } },
    { formatVersion: "1", sequence: 1, type: "transcript_item", sessionId: "single-snapshot", turnId: "first", at: "2026-11-28T00:00:01Z", payload: { kind: "user", sequence: 0, text: "Original task" } },
    { formatVersion: "1", sequence: 2, type: "transcript_item", sessionId: "single-snapshot", turnId: "first", at: "2026-11-28T00:00:02Z", payload: { kind: "assistant_text", sequence: 1, blockId: "answer", text: "Recorded result" } },
    { formatVersion: "1", sequence: 3, type: "terminal", sessionId: "single-snapshot", turnId: "first", at: "2026-11-28T00:00:03Z", payload: { reason: "completed", finishReason: "stop" } },
  ];
  const canonical = records.map(record => encodeLine(record.sequence, record)).join("");
  writeFileSync(file, canonical + (torn ? '{"interrupted"' : ""));
  let reads = 0;
  const original = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]) === file) reads++;
    return original(...args);
  });
  syncBuiltinESMExports();

  try {
    const opened = await openSession(ctxFor(home), { message: [], readStdin: false, resume: "single-snapshot" }, PRINT);
    assert.equal(opened.kind, "resume", JSON.stringify(opened.kind === "failed" ? opened.failure : undefined));
    if (opened.kind !== "resume") throw new Error("fixture did not resume");
    t.after(() => opened.session.release());
    assert.deepEqual(opened.records, records);
    assert.deepEqual(opened.transcript.map(item => item.sequence), [0, 1]);
    assert.equal(reads, torn ? 2 : 1, "one decode snapshot, plus a raw tail repair read when needed");
    assert.equal(original(file, "utf8"), canonical);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
