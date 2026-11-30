import type { ExecutionState } from "../domain/state.js";
import type { Engine } from "./runner-engine.js";

/**
 * What a reducer command *does*, once the turn loop has decided it exists.
 *
 * These five pieces were the second half of `runner.ts` — the half that talks
 * to ports — and they sit out here for the same reason `runner-engine.ts` does:
 * a file that reads as one thing (here: an effect command becoming side
 * effects) beats a file that carries two things and a 500-line rule.
 *
 * `dispatch` is the hinge. It is the only writer of `engine.state`, so every
 * mutation of a turn flows through the reducer and its command list; the loop
 * above never assigns state and never calls a port directly.
 */

/**
 * Reads the phase through a call boundary: narrowing survives `await`, so a
 * direct `engine.state.phase` read after a dispatch would be treated as
 * unchanged by the very dispatches that mutate it.
 */
export function currentPhase(engine: Engine): ExecutionState["phase"] {
  return engine.state.phase;
}

/** Tool calls issued but not yet settled: running or still awaiting permission. */
export function unsettledToolCallCount(state: ExecutionState): number {
  return Object.values(state.toolCalls).filter(
    (call) => call.status === "executing" || call.status === "awaiting_permission",
  ).length;
}
