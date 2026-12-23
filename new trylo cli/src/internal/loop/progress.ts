import { ExecutionProgressError, type ExecutionProgressPort, type ProgressWriteOutcome } from "../ports/execution-progress.js";
import type { StreamPartials } from "../protocol/stream-partial.js";
import type { Transcript } from "../protocol/transcript.js";
import { emitRaw } from "./journal-emit.js";
import type { Engine } from "./runner-engine.js";
import type { LoopPorts } from "./runner.js";

/**
 * A progress write that never reached the journal is a degraded session, not a
 * failed task: streamed text, reasoning and transcripts keep flowing in memory
 * and the user is told once that this turn's history may be incomplete when
 * resumed. Only an unresolved tool effect still stops the run (`settleEffect`).
 */
function journalDegraded(engine: Engine, stage: string, code: string): void {
  const key = `${stage}:${code}`;
  if (engine.durabilityWarning === key) return;

  engine.durabilityWarning = key;
  emitRaw(engine, "observation", {
    component: "journal",
    degraded: true,
    code: "progress_not_saved",
    stage,
    reason: code,
    message: `Progress could not be saved to the session journal (${stage}: ${code}). The task continues; this turn's history may be incomplete if the session is resumed.`,
  });
}

/** Returns whether the submitted facts were acknowledged as durable. */
export async function flushProgress(engine: Engine, ports: LoopPorts): Promise<boolean> {
  if (ports.progress === undefined) return true;

  const transcript = engine.transcript;
  const envelopes = engine.journal.events(engine.progressEnvelopeCount);
  const outcome = await ports.progress.flush({
    // Reasoning/text deltas change envelopes without changing this immutable
    // view. Re-submitting it makes the recorder serialize all prior history on
    // every delta. A replaced view still receives the recorder's conflict checks.
    transcript: engine.progressTranscript === transcript ? [] : transcript,
    envelopes,
    ...(engine.lastPromptInputCheckpoint === undefined ? {} : { promptInputCheckpoint: engine.lastPromptInputCheckpoint }),
  });

  if (!outcome.ok) {
    // The view and envelope cursor stay put, so the next flush re-submits the
    // same facts once the filesystem accepts writes again.
    journalDegraded(engine, "flush", outcome.code);
    return false;
  }

  engine.progressTranscript = transcript;
  engine.progressEnvelopeCount += envelopes.length;
  return true;
}

/** The provider accumulator owns these closed items until the stream returns. */
export async function flushStreamItems(engine: Engine, port: ExecutionProgressPort | undefined, items: Transcript): Promise<boolean> {
  if (port === undefined || items.length === 0) return true;

  const outcome = await port.flush({ transcript: items, envelopes: [] });
  if (!outcome.ok) {
    journalDegraded(engine, "transcript", outcome.code);
    return false;
  }
  return true;
}

/**
 * What is still open, made durable mid-stream.
 *
 * An empty set is not written at all: every block having closed is the common
 * end of a stream, and appending a "nothing is open" record would only add
 * bytes that say nothing.
 */
export async function preserveOpenBlocks(engine: Engine, port: ExecutionProgressPort | undefined, partials: StreamPartials): Promise<boolean> {
  if (port?.preserve === undefined || partials.length === 0) return true;

  const outcome = await port.preserve(partials);
  if (!outcome.ok) {
    journalDegraded(engine, "preserve", outcome.code);
    return false;
  }
  return true;
}

/**
 * Records that a tool is about to run. Returns whether the write-ahead intent
 * is durable: a tool whose intent cannot be recorded is not executed, and the
 * loop settles it with a visible failed result instead of stopping the turn.
 */
export async function issueEffect(engine: Engine, ports: LoopPorts, key: string): Promise<boolean> {
  if (ports.progress === undefined) return true;
  if (!await flushProgress(engine, ports)) return false;

  const outcome = await ports.progress.issue(key);
  if (!outcome.ok) {
    journalDegraded(engine, "issue", outcome.code);
    return false;
  }
  return true;
}

/** Tool settlement uses the canonical outcome, never the interpreter's ack set. */
export async function settleEffect(engine: Engine, ports: LoopPorts, key: string, callId: string): Promise<void> {
  if (ports.progress === undefined) return;
  await flushProgress(engine, ports);

  const result = [...engine.transcript].reverse().find(item => item.kind === "tool_result" && item.toolCallId === callId);
  const outcome = result?.kind === "tool_result" ? result.outcome : "unknown";
  const settled: ProgressWriteOutcome = await ports.progress.settle(key, outcome);

  if (settled.ok) return;
  // An outcome that cannot be reconciled is the one settlement failure that
  // still stops the run: a later attempt must not replay an uncertain effect.
  if (settled.code === "effect_reconciliation_required") {
    throw new ExecutionProgressError("settle", settled.code);
  }
  journalDegraded(engine, "settle", settled.code);
}