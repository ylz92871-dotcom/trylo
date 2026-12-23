import type { RuntimeIntent } from "./files.js";
import { MAX_RUNTIME_WAKE_REFS, type CentralRuntimeWake } from "./contracts.js";

/** Restart retains the original unconsumed notification. Recovery is needed
 * only when there is no pending notification to drain. */
export function pendingRuntimeWake(intent: Pick<RuntimeIntent, "wakeSequence" | "consumedSequence" | "wakeReason" | "sourceRefs" | "sourceBacklog"> | undefined) {
  return intent !== undefined && intent.wakeSequence > intent.consumedSequence
    ? { wakeReason: intent.wakeReason, sourceRefs: [...intent.sourceRefs],
      ...(intent.sourceBacklog === undefined ? {} : { sourceBacklog: [...intent.sourceBacklog] }) } : undefined;
}

function withSourceBatches(intent: RuntimeIntent, refs: readonly string[]): RuntimeIntent {
  const { sourceBacklog: _previous, ...state } = intent;
  const sourceBacklog = refs.slice(MAX_RUNTIME_WAKE_REFS);
  return { ...state, sourceRefs: refs.slice(0, MAX_RUNTIME_WAKE_REFS), ...(sourceBacklog.length === 0 ? {} : { sourceBacklog }) };
}

/** Persist all accepted sources while keeping each driver invocation bounded. */
export function queueRuntimeWake(intent: RuntimeIntent, wake: CentralRuntimeWake): RuntimeIntent {
  const references = intent.consumedSequence === intent.wakeSequence ? [] : [...intent.sourceRefs, ...(intent.sourceBacklog ?? [])];
  return withSourceBatches({ ...intent, wakeSequence: intent.wakeSequence + 1, wakeReason: wake.reason },
    [...new Set([...references, ...wake.sourceRefs])]);
}

export function consumeRuntimeWake(intent: RuntimeIntent, claimed: number, sourceRefs: readonly string[]): RuntimeIntent {
  if (intent.sourceBacklog === undefined) return { ...intent, consumedSequence: claimed };

  const seen = new Set(sourceRefs);
  const remaining = [...intent.sourceRefs, ...intent.sourceBacklog].filter(ref => !seen.has(ref));
  const wakeSequence = remaining.length > 0 && intent.wakeSequence === claimed ? claimed + 1 : intent.wakeSequence;
  return withSourceBatches({ ...intent, consumedSequence: claimed, wakeSequence }, remaining);
}
