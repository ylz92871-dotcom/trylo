import type { SessionPort } from "../../ports/session.js";

type AppendResult = Awaited<ReturnType<SessionPort["append"]>>;

const APPEND_SYSTEM_CODES = new Set(["ENOMEM", "EMFILE", "ENFILE", "EIO", "EACCES", "EPERM", "ENOENT", "EBUSY",
  "ENOSPC", "ERR_FS_FILE_TOO_LARGE", "ERR_STRING_TOO_LONG", "ERR_BUFFER_TOO_LARGE", "ERR_OUT_OF_RANGE"]);

/** Preserve a bounded cause without leaking exception messages, paths or data. */
function appendFailureCode(error: unknown): string {
  try {
    if (typeof error === "object" && error !== null && "code" in error) {
      const code = (error as { readonly code?: unknown }).code;
      if (typeof code === "string" && APPEND_SYSTEM_CODES.has(code)) return `session_append_threw:${code}`;
    }
    if (error instanceof RangeError) return "session_append_threw:RangeError";
    if (error instanceof TypeError) return "session_append_threw:TypeError";
  } catch { /* A diagnostic must not replace the original durability failure. */ }
  return "session_append_threw";
}

/**
 * One serialized append lane for loop and subagent facts.
 *
 * Appends run in submission order, but a failed append is not latched: the
 * caller decides whether the fact is re-submitted on a later flush, and a
 * transient filesystem denial must not poison the writer for the rest of the
 * process. Callers await their own append, so the lane is naturally bounded
 * by them; there is no queue-size rejection.
 */
export function serializeSessionWrites(base: SessionPort): SessionPort {
  let tail = Promise.resolve();

  return {
    start: input => base.start(input),
    attach: () => base.attach(),

    async append(record): Promise<AppendResult> {
      const operation = tail.then(async (): Promise<AppendResult> => {
        try {
          return await base.append(record);
        } catch (error) {
          return { ok: false, code: appendFailureCode(error) };
        }
      });

      tail = operation.then(() => undefined, () => undefined);

      return operation;
    },

    async read() {
      await tail;
      return base.read();
    },

    async readRecords() {
      await tail;
      return base.readRecords();
    },

    async repairTornTail() {
      await tail;
      return base.repairTornTail();
    },

    async release() {
      await tail;
      await base.release();
    },
  };
}
