import type { RunCommandOptions } from "./args.js";
import type { CliContext } from "./context.js";
import type { CliSink } from "./render.js";
import { prepareRun, type RunFailure, type RunScaffold } from "./run-command.js";
import type { TurnOutcome } from "./host.js";
import { type TuiIo } from "./tui/io.js";

/**
 * Interactive REPL.
 *
 * It owns no loop of its own: every turn goes through the same run host as
 * `trylo run`, and the conversation history advances by feeding the previous
 * turn's transcript back in. The REPL always persists, so `/resume` and
 * `trylo session list` have something real to point at.
 */

export type Mode = "interactive" | "non_interactive";

export function isTurnOutcome(value: TurnOutcome | RunFailure): value is TurnOutcome {
  return "result" in value;
}

export async function openReplSession(
  ctx: CliContext,
  sink: CliSink,
  mode: Mode,
  options: RunCommandOptions,
): Promise<RunScaffold | RunFailure> {
  // The warm layer rides on the scaffold (`prepareRun` builds one), so every
  // turn in this shell shares one provider — and a run that makes one turn is
  // untouched by the layer existing.
  return prepareRun(ctx, { options, sink, permissionMode: mode });
}

/** Slash outcomes distinguish a failed new session from a failed resume. */
export type SlashResult =
  | { readonly kind: "continue" }
  | { readonly kind: "exit" }
  | { readonly kind: "replaced"; readonly scaffold: RunScaffold; readonly note: string }
  | { readonly kind: "fatal"; readonly failure: RunFailure }
  | { readonly kind: "soft_failure"; readonly failure: RunFailure };

export type SlashDeps = {
  readonly ctx: CliContext;
  readonly sink: CliSink;
  readonly mode: Mode;
  readonly scaffold: RunScaffold;
  readonly io: TuiIo;
};
