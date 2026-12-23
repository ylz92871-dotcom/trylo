import type { MethodLayer } from "./contracts.js";
import type { MethodUsage } from "./method-usage.js";

export const WORKING_LAYER_CAPACITY = 200;
export const SETTLE_BATCH_MAX = 16;
export const SETTLE_MIN_FIELDINGS = 3;
export const SETTLE_MIN_HELPED = 2;

function qualifiesForMiddle(fielded: number, helped: number): boolean {
  return fielded >= SETTLE_MIN_FIELDINGS && helped >= SETTLE_MIN_HELPED;
}

/** The saved promotion is historical. Current evidence decides whether
 * it still protects this version from working-set eviction. */
export function effectiveRetentionLayer(saved: MethodLayer | undefined, usage: MethodUsage | undefined): MethodLayer {
  if (saved === undefined || saved === "working" || usage === undefined) return "working";
  return qualifiesForMiddle(usage.turns.size, usage.helpedTurns.size) ? "middle" : "working";
}

export function nextMethodLayer(input: {
  readonly layer: MethodLayer;
  readonly fielded: number;
  readonly helped: number;
  readonly lastUsedAt: string | undefined;
  readonly at: string;
}): MethodLayer | undefined {
  const now = Date.parse(input.at);
  if (!Number.isFinite(now)) return undefined;

  if (input.layer === "working" && qualifiesForMiddle(input.fielded, input.helped)) {
    return "middle";
  }

  // Stable admission is owned by method's prospective evidence + snapshot-bound
  // model review. Counts and recency cannot bypass either gate, including replay.
  return undefined;
}
