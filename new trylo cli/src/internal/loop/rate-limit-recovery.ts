import type { ProviderEvent, ProviderRecoveryHint } from "../ports/provider.js";
import type { StreamAccumulator } from "./stream-blocks.js";

/**
 * Provider rate-limit recovery for interactive turns.
 *
 * A rate limit that arrives before any response bytes is a temporary provider
 * window, not a task failure. Mainstream agents (Claude Code, Codex, the
 * OpenAI/Anthropic SDKs) honor the provider's Retry-After window and resend
 * the same request instead of ending the turn or subagent. We do the same,
 * bounded per request: after the provider's own stated window has elapsed and
 * the request is still refused, the failure becomes explicit rather than
 * looping forever.
 */
export const MAX_RATE_LIMIT_WAITS = 2;

/** Longer windows are reported to the caller instead of silently sleeping for hours. */
export const MAX_RATE_LIMIT_WAIT_MS = 5 * 60_000;

/**
 * Record a pre-header rate-limit window when resending the same request is
 * safe: nothing was streamed, mapped to the journal, or committed to the
 * transcript. Later errors never overwrite the first recorded window.
 */
export function captureRateLimitRecovery(acc: StreamAccumulator, event: Extract<ProviderEvent, { type: "error" }>): void {
  if (acc.rateLimitRecovery !== undefined || event.class !== "rate_limit" || event.retryable !== true) return;
  if (event.phase !== "before_headers" || event.recovery === undefined) return;
  if (acc.sawStreamStart || acc.sawFinish || acc.inputs.length > 0 || acc.transcriptItems.length > 0) return;
  acc.rateLimitRecovery = event.recovery;
}

/** Milliseconds until the provider's earliest permitted reconsideration. */
export function rateLimitWaitMs(recovery: ProviderRecoveryHint, now: number): number | undefined {
  const delay = recovery.kind === "after" ? recovery.delayMs
    : recovery.kind === "at" ? recovery.atMs - now
    : Math.max(recovery.delayMs, recovery.atMs - now);
  return Number.isSafeInteger(delay) && delay >= 0 ? delay : undefined;
}

/** Default abortable wait between a recovery hint and retrying the same request. */
export function waitForProviderWindow(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
