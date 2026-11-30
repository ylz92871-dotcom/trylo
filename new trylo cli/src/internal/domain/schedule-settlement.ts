import { type OccurrenceRunnerResult, type OccurrenceState, type Schedule } from "../ports/schedule.js";

/**
 * Whether a recurring schedule has outlived its ceiling.
 *
 * Reused from `cronScheduler.ts::isRecurringTaskAged`, including the two
 * exemptions that make it usable: a permanent schedule never ages, and a limit
 * of `0` means unlimited. One-shots never age out by age — they are removed
 * when they fire.
 */
export function isRecurringScheduleAged(
  schedule: Schedule,
  nowMs: number,
  maxAgeMs: number,
): boolean {
  if (maxAgeMs === 0 || schedule.recurring !== true || schedule.permanent === true) {
    return false;
  }
  return nowMs - schedule.createdAtMs >= maxAgeMs;
}

/**
 * Schedules that should be removed once their occurrence settles.
 *
 * A one-shot is done once it fires; a recurring schedule that has outlived its
 * ceiling gets one final fire and then goes, which is the reused behaviour and
 * the reason the ceiling exists.
 *
 * Lives here rather than in `schedule-queries.ts` because it is a decision, not
 * a lookup: it consults the age rule, and a module that only asked questions
 * about a collection would not own it.
 */
export function shouldRetireAfterFire(schedule: Schedule, nowMs: number, maxAgeMs: number): boolean {
  if (schedule.recurring !== true) {
    return true;
  }
  return isRecurringScheduleAged(schedule, nowMs, maxAgeMs);
}

/**
 * The next state after a settle attempt.
 *
 * Exhaustive over the runner's outcomes so a new outcome cannot be added
 * without deciding what it means for the occurrence. In particular `unknown` is
 * a terminal state here and never a retry: retrying an effect nobody observed is
 * how a file gets written twice.
 *
 * `cancelled` splits on whether the work left this process. `due` and `claimed`
 * never reached a runner, so they settle as `cancelled` with the reason and no
 * fabricated attempt result. `dispatched` already did, so an interruption is an
 * observation gap rather than proof nothing ran: it settles as `unknown` with
 * the attempt kept for reconciliation, and is never recorded as `completed`.
 * An already-terminal occurrence stays as it is — a late stop must not rewrite
 * what was recorded.
 */
export function settledState(
  current: OccurrenceState,
  outcome: OccurrenceRunnerResult,
  nowMs: number,
): OccurrenceState {
  const attemptId = current.state === "due" ? "unattributed" : "attemptId" in current ? current.attemptId : "unattributed";
  switch (outcome.outcome) {
    case "completed":
      return { state: "completed", attemptId, completedAtMs: nowMs, result: outcome.result };
    case "failed":
      return { state: "failed", attemptId, failedAtMs: nowMs, code: outcome.code, message: outcome.message };
    case "unknown":
      return { state: "unknown", attemptId, observedAtMs: nowMs, reason: outcome.reason };
    case "cancelled": {
      if (
        current.state === "completed" ||
        current.state === "failed" ||
        current.state === "cancelled" ||
        current.state === "unknown"
      ) {
        return current;
      }

      if (current.state === "dispatched") {
        return { state: "unknown", attemptId, observedAtMs: nowMs, reason: outcome.reason };
      }

      return { state: "cancelled", cancelledAtMs: nowMs, reason: outcome.reason };
    }
  }
}
