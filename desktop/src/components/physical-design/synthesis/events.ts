// Phase runs and metric-anchored events for one synthesized chain trace.
// Every anchor is resolved against a recorded frame's t_ms. `hold_ms` and
// `withdrawn_ms` describe dwell durations and are never seek positions.
import type { ChainAttempt, ChainFrame, ChainTrace } from './types'

export type ChainEventLabel = 'touch' | 'lift' | 'unload' | 'release' | 'withdraw'

export interface ChainPhaseSegment {
  phase: string
  first: number
  last: number
}

export interface ChainEvent {
  label: ChainEventLabel
  ms: number
  index: number
}

export interface ChainEvents {
  segments: ChainPhaseSegment[]
  events: ChainEvent[]
}

// Point observations only. A duration cannot answer "which sample happened here?".
const EVENT_METRICS: readonly { label: ChainEventLabel, metric: string }[] = [
  { label: 'touch', metric: 'first_touch_ms' },
  { label: 'lift', metric: 'pickup_ms' },
  { label: 'unload', metric: 'unloaded_at_ms' },
  { label: 'release', metric: 'release_ms' },
  { label: 'withdraw', metric: 'withdrawn_at_ms' },
]

function phaseSegments(frames: readonly ChainFrame[]): ChainPhaseSegment[] {
  const runs: ChainPhaseSegment[] = []
  for (const [index, frame] of frames.entries()) {
    // The t=0 sample is the pre-motion state. Some producers leave the first
    // plan phase on it; keep that sample out of the interval that actually moved.
    const phase = index === 0 && frame.t_ms === 0 ? 'initial' : frame.phase
    const run = runs.at(-1)
    if (run?.phase === phase) run.last = index
    else runs.push({ phase, first: index, last: index })
  }
  return runs
}

function eventAnchors(attempt: ChainAttempt, trace: ChainTrace): ChainEvent[] {
  // Receipt metrics belong to one trace identity. Never anchor one attempt's
  // timestamps inside another attempt's frames.
  if (attempt.id !== trace.id) return []

  const anchors: ChainEvent[] = []
  for (const { label, metric } of EVENT_METRICS) {
    const ms = attempt.metrics[metric]
    if (typeof ms !== 'number' || !Number.isFinite(ms)) continue
    // Exact millisecond only: a missing sample omits the event instead of
    // snapping the seek target to a neighbouring frame.
    const index = trace.frames.findIndex(frame => frame.t_ms === ms)
    if (index < 0) continue
    anchors.push({ label, ms, index })
  }
  return anchors
}

export function chainEvents(attempt: ChainAttempt, trace: ChainTrace): ChainEvents {
  return { segments: phaseSegments(trace.frames), events: eventAnchors(attempt, trace) }
}
