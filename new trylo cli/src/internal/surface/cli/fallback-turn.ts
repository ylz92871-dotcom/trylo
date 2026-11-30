import { isTurnFailure, executeTurn, type TurnHostInput, type TurnOutcome } from "./host.js";
import type { CliContext } from "./context.js";
import type { RunFailure, RunScaffold } from "./run-command.js";
import { EXIT_CODES } from "../../protocol/cli-stream.js";
import { BootstrapContextError, bootstrapContextFailure, bootstrapForFallback } from "./bootstrap-context.js";

/**
 * One bounded model fallback (WP18.2: L05, legacy `query.ts:911`).
 *
 * Only when the primary attempt ended `TEMPORARY` — the exit the host assigns
 * to `rate_limit`/`server`/`network`/`timeout` provider errors — and only in
 * non-interactive mode, mirroring legacy ("only works with --print"): an
 * interactive run reports the transient failure to the person driving it
 * instead of silently switching the model under them. The retry carries the
 * failed attempt's transcript, runs under a fresh turn id, and says so in the
 * warnings; a fallback that fails too is the turn's failure, never a third
 * attempt.
 */
export async function maybeFallbackTurn(
  ctx: CliContext,
  scaffold: RunScaffold,
  base: TurnHostInput,
  outcome: TurnOutcome,
  permissionMode: "interactive" | "non_interactive",
): Promise<TurnOutcome | RunFailure> {
  const fallback = scaffold.fallbackModel;
  if (
    fallback === undefined ||
    permissionMode !== "non_interactive" ||
    outcome.exitCode !== EXIT_CODES.TEMPORARY ||
    outcome.providerErrorClass === "quota" ||
    fallback === scaffold.model
  ) {
    return outcome;
  }

  const { bootstrap: _initialImport, providerWaitObservation: _initialWait, ...retryBase } = base;
  let bootstrap: Awaited<ReturnType<typeof bootstrapForFallback>>;

  try { bootstrap = await bootstrapForFallback(base); }
  catch (error) {
    if (!(error instanceof BootstrapContextError)) throw error;
    await base.session?.release();
    return { ...bootstrapContextFailure(error), ...(base.session === undefined ? {} : { continuation: "session_closed" as const }) };
  }

  const retried = await executeTurn({
    ...retryBase,
    ...bootstrap,
    turnId: ctx.newId("turn"),
    correlationId: ctx.newId("cor"),
    model: fallback,
    resumeTranscript: outcome.transcript,
    ...(outcome.view === undefined ? {} : { resumeView: outcome.view }),
  });
  if (isTurnFailure(retried)) {
    return retried;
  }

  // Both attempts' debts are handed back, oldest first: what the first turn was
  // given belongs to a turn that is over, and the retry has an id of its own, so
  // neither is anyone's to drop (WP08.3).
  const unconsumed = [...(outcome.unconsumedInput ?? []), ...(retried.unconsumedInput ?? [])];

  return {
    ...retried,
    warnings: [
      ...outcome.warnings,
      `model_fallback: primary model ${scaffold.model} failed transiently; retried once on ${fallback}`,
      ...retried.warnings,
    ],
    ...(unconsumed.length === 0 ? {} : { unconsumedInput: unconsumed }),
  };
}
