import { EXIT_CODES, type ExitCode } from "../../protocol/cli-stream.js";
import type { CliContext } from "./context.js";
import { reportFailure } from "./run-failure.js";

/**
 * WP02 session verbs beyond `list`: inspect, branch, name, export, park and
 * delete sessions.
 *
 * Every verb is read- or write-through the Session management service's own
 * files (the journal via its store, the sidecar via `session-meta.ts`). No
 * verb here takes the session writer lock except `fork`, which must: it
 * starts the child session it creates. Nothing here reinterprets the journal
 * — failures name the file and the code, and the journal is left as found.
 */

export function invalidId(ctx: CliContext, id: string): ExitCode {
  return reportFailure(ctx, {
    exitCode: EXIT_CODES.USAGE,
    message: `invalid session id: ${id}`,
    hint: "use letters, digits, dot, dash and underscore, at most 128 characters",
  });
}

export function missingSession(ctx: CliContext, id: string): ExitCode {
  return reportFailure(ctx, {
    exitCode: EXIT_CODES.CONFIG,
    message: `no such session: ${id}`,
    hint: "`trylo session list` shows the resumable ones",
  });
}

export function unreadableSession(ctx: CliContext, id: string, code: string): ExitCode {
  return reportFailure(ctx, {
    exitCode: EXIT_CODES.CONFIG,
    message: `session ${id} is not readable: ${code}`,
    hint: `run \`trylo session info ${id}\` for the detail; a session that cannot be proven intact is never partially shown`,
  });
}

export function corruptSidecar(ctx: CliContext, dir: string, id: string): ExitCode {
  return reportFailure(ctx, {
    exitCode: EXIT_CODES.CONFIG,
    message: `session ${id} has a corrupt sidecar`,
    hint: `remove ${dir}/${id}.meta.json to regenerate it; the journal is untouched`,
  });
}
