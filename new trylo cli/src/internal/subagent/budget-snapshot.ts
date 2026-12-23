import type { SubagentBudgetSnapshot } from "./types.js";

/** Continuation accumulates usage facts; parking never resets the recorded total. */
export function accumulatedBudget(current: SubagentBudgetSnapshot | undefined,
  prior: SubagentBudgetSnapshot | undefined): SubagentBudgetSnapshot | undefined {
  if (current === undefined || prior === undefined) return current;
  return { ...current, tokensUsed: prior.tokensUsed + current.tokensUsed,
    ...(current.timeoutMs === undefined ? {} : { timeoutMs:
      (prior.timeoutMs === undefined || prior.timeRemainingMs === undefined ? 0 : prior.timeoutMs - prior.timeRemainingMs) + current.timeoutMs }) };
}
