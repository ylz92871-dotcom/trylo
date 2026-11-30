import { EXIT_CODES, type ExitCode } from "../../protocol/cli-stream.js";
import { type ScheduleFailureCode } from "../../ports/schedule.js";
import type { CliContext } from "./context.js";

/**
 * `trylo schedule` handlers (WP26 / A06).
 *
 * ## What firing actually does
 *
 * A `queue`-delivery occurrence is handed to the **existing** per-session
 * background queue (`ports/background-queue.ts`, built by WP08) and nothing
 * else. That is the whole execution path, and it is deliberately not a second
 * one: the scheduler's job is to decide *when*, and the queue plus the session
 * already own *what happens next*. A scheduler with its own runner would be a
 * second way to start a turn, with its own idea of which session is current.
 *
 * The consequence worth stating: **firing is durable but not synchronous.** Once
 * the message is in the queue, the turn happens when that session next goes
 * idle, and `run` has exited by then. That is the same promise `trylo queue
 * --message` makes, and reusing it means one queue, one dispatch rule, one
 * place where a message can be dropped before it is delivered.
 *
 * ## A refused read is never an empty list
 *
 * `list` on an unreadable record exits with a message, because "you have nothing
 * scheduled" and "I could not read your schedules" lead a person to opposite
 * conclusions and only one of them is true.
 */

export const TRANSIENT: ReadonlySet<ScheduleFailureCode> = new Set(["not_owner", "schedule_unwritable"]);

export function exitCodeFor(code: ScheduleFailureCode): ExitCode {
  return TRANSIENT.has(code) ? EXIT_CODES.TEMPORARY : EXIT_CODES.USAGE;
}

/** What a refusal means for the person reading it, and what they can do. */
export function explain(code: ScheduleFailureCode): { readonly message: string; readonly hint: string } {
  switch (code) {
    case "invalid_expression":
      return {
        message: "that cron expression is not a 5-field expression",
        hint: 'use minute hour day-of-month month day-of-week, e.g. "0 9 * * 1-5"',
      };
    case "invalid_prompt":
      return { message: "the prompt is empty", hint: "pass --prompt with the text to run" };
    case "too_many_schedules":
      return { message: "you already have the maximum number of schedules", hint: "remove one first" };
    case "unknown_schedule":
      return { message: "no such schedule", hint: "run `trylo schedule list` to see the ids" };
    case "already_tombstoned":
      return { message: "that schedule is already deleted", hint: "nothing left to do" };
    case "not_owner":
      return {
        message: "another scheduler holds the lease",
        hint: "only one scheduler runs at a time; the other one is already doing this",
      };
    case "lease_lost":
      return {
        message: "this process no longer holds the scheduler lease",
        hint: "another scheduler took over; stop rather than race it",
      };
    case "occurrence_already_claimed":
      return { message: "another scheduler already claimed that occurrence", hint: "nothing to do here" };
    case "schedule_unreadable":
      return {
        message: "the schedule record could not be read",
        hint: "check that the file is intact; it has not been rewritten",
      };
    case "schedule_unwritable":
      return { message: "the schedule record could not be written", hint: "check permissions and free space" };
  }
}

export function reportRefusal(
  ctx: CliContext,
  code: ScheduleFailureCode,
  message: string,
  hint: string,
  json: boolean,
): void {
  if (json) {
    ctx.stdout(`${JSON.stringify({ ok: false, code, message })}\n`);
    return;
  }
  ctx.stderr(`${message}: ${code}\n${hint}\n`);
}
