import type { EffectCommand } from "../domain/command.js";
import { createParallelGate } from "../domain/parallel-gate.js";
import { settlementOrder } from "../domain/tool-batch.js";
import type { ToolOutcome } from "../ports/tools.js";
import { toolHostFor, type ViewDeps } from "./host-views.js";
import type { Engine } from "./runner-engine.js";
import type { LoopPorts } from "./runner.js";
import { settleToolOutcome } from "./tool-execution.js";
import { flushProgress, issueEffect, settleEffect } from "./progress.js";
import { executionCallOf, executeUnderGate, prepareToolWrite } from "./tool-execution-gate.js";

export type ExecutionCommand = Extract<EffectCommand, { type: "execute_tool" }>;

/** The write-ahead intent reached no disk, so the effect never started. */
export const JOURNAL_UNWRITABLE_OUTCOME: ToolOutcome = {
  outcome: "error",
  code: "journal_unavailable",
  message: "The session journal could not record this tool call, so it was not executed. Continue without running it and tell the user the session journal is unavailable.",
};

type BatchControl = {
  readonly stop: () => Promise<boolean>;
  readonly stopped: () => boolean;
  readonly views: ViewDeps;
};

/**
 * Executes one batch of tool calls concurrently and settles them in id order.
 *
 * The split is the whole point. Calls run together because waiting for a slow
 * read before starting the next one is the delay this shape exists to remove;
 * results are written in `settlementOrder` because the journal is a record, and
 * a record whose order depends on which call happened to finish first cannot be
 * replayed or compared (`domain/tool-batch.ts`).
 *
 * Which calls may overlap is decided by the gate, not here: a tool that
 * declared `parallelSafe` takes the shared lock, anything else takes the
 * exclusive one, so a batch of mixed tools is safe without this code knowing
 * which of them writes.
 */
export async function runExecutionsTogether(
  engine: Engine,
  ports: LoopPorts,
  commands: ReadonlyArray<ExecutionCommand>,
  control: BatchControl,
): Promise<void> {
  if (await control.stop()) return;

  const host = toolHostFor(engine, ports, control.views);
  const gate = createParallelGate();
  const runs = commands
    .filter((command) => !engine.committed.has(command.idempotencyKey))
    .map((command) => ({ command, call: executionCallOf(host, command.toolCallId) }));

  // Checkpointing is preparation, not an issued user effect. A cancelled
  // snapshot must not require reconciliation for a tool that never dispatched.
  for (const run of runs) {
    await prepareToolWrite(ports, host, run.call);
    if (await control.stop()) return;
  }

  // Progress opens for every member, in the provider's order, before any of
  // them runs: a batch that reported its first "started" after the others had
  // already finished would read as a queue, not as concurrency.
  const issued: typeof runs = [];
  const journalBlocked: typeof runs = [];
  for (const run of runs) {
    if (await control.stop()) break;

    engine.issued.add(run.command.idempotencyKey);
    if (await issueEffect(engine, ports, run.command.idempotencyKey)) {
      issued.push(run);
    } else {
      // Without a durable intent the member must not run; settle it locally as
      // a failed call instead of stopping the whole turn.
      engine.issued.delete(run.command.idempotencyKey);
      journalBlocked.push(run);
    }
  }

  const outcomes = new Map<string, Promise<ToolOutcome>>();

  for (const run of issued) {
    outcomes.set(run.command.toolCallId, executeUnderGate(ports, gate, host, run.call, control.stopped));
  }

  const blockedIds = journalBlocked.map((run) => run.command.toolCallId);
  for (const toolCallId of settlementOrder([...outcomes.keys(), ...blockedIds])) {
    const run = runs.find((item) => item.command.toolCallId === toolCallId);
    const pending = outcomes.get(toolCallId);
    if (run === undefined) {
      continue;
    }

    if (pending === undefined) {
      if (run.call === undefined) {
        await host.dispatch({
          type: "tool_unknown",
          eventId: host.nextEventId(),
          toolCallId,
          message: "unknown_tool_call",
        });
      } else {
        await settleToolOutcome(host, run.call, JOURNAL_UNWRITABLE_OUTCOME);
      }

      engine.committed.add(run.command.idempotencyKey);
      continue;
    }

    if (run.call === undefined) {
      await host.dispatch({
        type: "tool_unknown",
        eventId: host.nextEventId(),
        toolCallId,
        message: "unknown_tool_call",
      });
    } else {
      await settleToolOutcome(host, run.call, await pending);
    }

    await settleEffect(engine, ports, run.command.idempotencyKey, toolCallId);
    engine.committed.add(run.command.idempotencyKey);
  }

  await flushProgress(engine, ports);
}