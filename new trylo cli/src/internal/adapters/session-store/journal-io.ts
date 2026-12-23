import {
  closeSync,
  existsSync,
  ftruncateSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { splitLines } from "./codec.js";
import { acquireWriterLock, ownsWriterLock, releaseWriterLock, type ProcessStatus, type WriterLock } from "./writer-lock.js";

/**
 * The filesystem mechanics of the NDJSON session journal: the writer lock, the
 * append, the raw read, and the one repair that is allowed to remove bytes.
 *
 * Split out of `ndjson.ts` so that file can stay about *what the session port
 * promises* while this one is about *how bytes reach the disk*. Three rules are
 * load-bearing and are the reason these functions are small and separate:
 *
 *  - **Single writer, proven not assumed.** `held` records whether *this*
 *    instance took the lock. Existence of the lock file alone would let any
 *    second writer append as soon as someone else held it, which is the
 *    opposite of a single-writer guarantee. Only the owner token releases a
 *    lock; a guarded recovery may reclaim a provably dead process's lock.
 *  - **Every append is fsynced before it is acknowledged**, so a crash cannot
 *    leave a record the process believed was durable.
 *  - **Repair is a truncation to the last newline, never a rewrite of earlier
 *    records.** The bytes kept are handed in by the caller, which is where the
 *    decision about *what* is a torn tail lives.
 */

export type NdjsonStoreConfig = {
  readonly path: string;
  readonly lockPath?: string;
  readonly ownerPid?: number;
  readonly ownerToken?: string;
  readonly processStatus?: (pid: number) => ProcessStatus;
};

export type JournalIo = {
  readonly file: string;
  readonly lockPath: string;
  readonly writerLock: WriterLock;
  /** Whether *this* instance took the lock. See the module comment. */
  held: boolean;
  /** Cursor belongs only to this locked writer; reads/recovery still decode the full journal. */
  position?: { readonly sequence: number; readonly size: number; readonly modifiedMs: number; readonly tornTail: boolean } | undefined;
  /** A failed append of this writer left bytes behind that its cleanup could not remove yet. */
  ownPartialTail?: boolean | undefined;
};

export type LockOutcome = { ok: true } | { ok: false; code: string };

export type JournalAppendOutcome = { readonly ok: true } | { readonly ok: false; readonly code: string };

export function createJournalIo(config: NdjsonStoreConfig): JournalIo {
  const lockPath = config.lockPath ?? `${config.path}.lock`;
  return {
    file: config.path,
    lockPath,
    writerLock: { path: lockPath, identity: { pid: config.ownerPid ?? process.pid, token: config.ownerToken ?? randomUUID() },
      processStatus: config.processStatus ?? processStatus },
    held: false,
  };
}

export function journalExists(io: JournalIo): boolean {
  return existsSync(io.file);
}

/**
 * The sessions directory is the store's own business: without it the writer
 * lock cannot be taken and every run would look like a conflict.
 */
export function ensureJournalDirectory(io: JournalIo): boolean {
  try {
    mkdirSync(path.dirname(io.file), { recursive: true });
    return true;
  } catch {
    return false;
  }
}

export function acquireLock(io: JournalIo): LockOutcome {
  if (!acquireWriterLock(io.writerLock)) return { ok: false, code: "lock_conflict" };
  io.held = true;
  io.position = undefined;
  return { ok: true };
}

/** Held by us, and the lock file is still the one we wrote. */
export function stillHoldingLock(io: JournalIo): boolean {
  return io.held && ownsWriterLock(io.writerLock);
}

export function releaseLock(io: JournalIo): void {
  if (!io.held) {
    return;
  }
  io.held = false;
  io.position = undefined;
  releaseWriterLock(io.writerLock);
}

function processStatus(pid: number): ProcessStatus {
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH") return "dead";
    return "unknown"; // Permission errors and reused live PIDs never authorize reclamation.
  }
}

export function readJournalRaw(io: JournalIo): string {
  return existsSync(io.file) ? readFileSync(io.file, "utf8") : "";
}

/** Seed cursor directly after a full lock-held journal decode to avoid re-scanning on first append. */
export function seedJournalPosition(io: JournalIo, sequence: number, tornTail: boolean): void {
  const current = journalExists(io) ? statSync(io.file) : undefined;
  io.position = {
    sequence,
    size: current?.size ?? 0,
    modifiedMs: current?.mtimeMs ?? 0,
    tornTail,
  };
}

/** Re-scan after external file changes or repairs, otherwise advance the owned cursor. */
export function journalPosition(io: JournalIo): { readonly sequence: number; readonly tornTail: boolean } {
  const current = journalExists(io) ? statSync(io.file) : undefined;
  const size = current?.size ?? 0;
  const modifiedMs = current?.mtimeMs ?? 0;
  if (io.position === undefined || io.position.size !== size || io.position.modifiedMs !== modifiedMs) {
    const { lines, tornTail } = splitLines(readJournalRaw(io));
    io.position = { sequence: lines.length, size, modifiedMs, tornTail };
  }

  return io.position;
}

/**
 * Windows antivirus scanners, search indexers and backup tools briefly open a
 * file they inspect without granting write sharing. During that window an
 * append's `openSync` fails with EBUSY (or EPERM/EACCES) even though the file
 * is perfectly healthy a moment later. These codes are retried with a short
 * backoff before the append is reported as failed.
 */
const TRANSIENT_APPEND_CODES = new Set(["EBUSY", "EPERM", "EACCES", "EAGAIN", "EMFILE", "ENFILE", "EIO", "UNKNOWN"]);
const APPEND_RETRY_DELAYS_MS = [0, 15, 40, 100, 200];
const TAIL_SCAN_CHUNK_BYTES = 64 * 1024;

type AppendProbe = "intact" | "nothing" | "partial" | "ambiguous";

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z0-9_]+$/u.test(code)) return code;
  }
  return undefined;
}

function delay(ms: number): Promise<void> {
  return ms <= 0 ? Promise.resolve() : new Promise((resolve) => { setTimeout(resolve, ms); });
}

/** What reached the file after a failed append: the whole line, nothing, a prefix, or something else. */
function probeAppend(io: JournalIo, previousSize: number, bytes: Buffer): AppendProbe {
  try {
    const size = statSync(io.file).size;
    if (size === previousSize) return "nothing";
    if (size > previousSize && size < previousSize + bytes.length) return "partial";
    if (size !== previousSize + bytes.length) return "ambiguous";
    const handle = openSync(io.file, "r");
    try {
      const tail = Buffer.allocUnsafe(bytes.length);
      const count = readSync(handle, tail, 0, bytes.length, previousSize);
      return count === bytes.length && tail.equals(bytes) ? "intact" : "ambiguous";
    } finally {
      closeSync(handle);
    }
  } catch {
    return "ambiguous";
  }
}

/**
 * Truncates an unterminated final line, keeping everything before the last
 * newline. Used only while this writer holds the lock and only on bytes the
 * writer itself left mid-append (never acknowledged, never a complete record).
 */
export function truncateTornTail(io: JournalIo): boolean {
  io.position = undefined;
  try {
    const handle = openSync(io.file, "r+");
    try {
      const size = statSync(io.file).size;
      const chunk = Buffer.allocUnsafe(TAIL_SCAN_CHUNK_BYTES);
      let position = size;
      let keep = 0;
      let found = false;
      while (position > 0 && !found) {
        const length = Math.min(chunk.length, position);
        position -= length;
        readSync(handle, chunk, 0, length, position);
        const index = chunk.subarray(0, length).lastIndexOf(0x0a);
        if (index !== -1) {
          keep = position + index + 1;
          found = true;
        }
      }
      if (keep < size) ftruncateSync(handle, keep);
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    return true;
  } catch {
    return false;
  }
}

export async function appendJournalLine(io: JournalIo, text: string): Promise<JournalAppendOutcome> {
  const bytes = Buffer.from(text, "utf8");
  let lastCode = "append_failed:unknown";

  for (const wait of APPEND_RETRY_DELAYS_MS) {
    await delay(wait);

    let previousSize: number;
    try {
      previousSize = journalExists(io) ? statSync(io.file).size : 0;
    } catch (error) {
      lastCode = `append_failed:${errorCodeOf(error) ?? "unknown"}`;
      io.position = undefined;
      continue;
    }

    try {
      const handle = openSync(io.file, "a");

      try {
        let offset = 0;
        while (offset < bytes.length) {
          const written = writeSync(handle, bytes, offset, bytes.length - offset);
          if (written <= 0) {
            const shortWrite: NodeJS.ErrnoException = new Error("short journal append");
            shortWrite.code = "EIO";
            throw shortWrite;
          }
          offset += written;
        }
        fsyncSync(handle);
      } finally {
        closeSync(handle);
      }

      if (io.position !== undefined) {
        try {
          const current = statSync(io.file);
          io.position = { sequence: io.position.sequence + 1, size: current.size, modifiedMs: current.mtimeMs, tornTail: false };
        } catch {
          io.position = undefined;
        }
      }
      io.ownPartialTail = false;

      return { ok: true };
    } catch (error) {
      io.position = undefined;
      const code = errorCodeOf(error);
      lastCode = `append_failed:${code ?? "unknown"}`;

      // A failure after some bytes were written must never be retried blindly:
      // the line may have landed completely (then retrying would duplicate the
      // fact) or only partially (then the fragment has to go before a retry).
      const probe = probeAppend(io, previousSize, bytes);
      if (probe === "intact") return { ok: true };
      if (probe === "partial") io.ownPartialTail = !truncateTornTail(io);
      if (probe === "ambiguous") break;
      if (code !== undefined && TRANSIENT_APPEND_CODES.has(code)) continue;
      break;
    }
  }

  return { ok: false, code: lastCode };
}

/**
 * Replaces the journal with `kept` and fsyncs it. Used only by the torn-tail
 * repair, and only ever with a prefix of what was already there.
 */
export function rewriteJournal(io: JournalIo, kept: string): boolean {
  io.position = undefined;
  try {
    writeFileSync(io.file, kept);
    const handle = openSync(io.file, "r+");

    try {
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }

    return true;
  } catch {
    return false;
  }
}
