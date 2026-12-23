import { setTimeout as sleep } from "node:timers/promises";

export type LspRestartOptions = {
  readonly now?: () => number;
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>;
};

const BASE_BACKOFF_MS = 250;
const MAX_CONSECUTIVE_FAILURES = 4;
const COOLDOWN_MS = 30_000;

/** Counts failed generations until one has answered a real query. */
export class LspRestart {
  private failures = 0;
  private nextAttempt = 0;
  private readonly now: () => number;
  private readonly wait: NonNullable<LspRestartOptions["wait"]>;

  constructor(options: LspRestartOptions = {}) {
    this.now = options.now ?? Date.now;
    this.wait = options.wait ?? ((ms, signal) => sleep(ms, undefined, { signal }));
  }

  get consecutiveFailures(): number { return this.failures; }

  get cooldownMs(): number {
    return this.failures >= MAX_CONSECUTIVE_FAILURES ? this.remaining() : 0;
  }

  failed(): void {
    this.failures++;
    const delay = this.failures >= MAX_CONSECUTIVE_FAILURES
      ? COOLDOWN_MS : BASE_BACKOFF_MS * 2 ** (this.failures - 1);
    this.nextAttempt = this.now() + delay;
  }

  healthy(): void {
    this.failures = 0;
    this.nextAttempt = 0;
  }

  async awaitRetry(signal: AbortSignal): Promise<void> {
    if (this.failures >= MAX_CONSECUTIVE_FAILURES && this.cooldownMs === 0) this.healthy();
    const delay = this.remaining();
    if (delay > 0) await this.wait(delay, signal);
    signal.throwIfAborted();
  }

  private remaining(): number {
    return Math.max(0, this.nextAttempt - this.now());
  }
}
