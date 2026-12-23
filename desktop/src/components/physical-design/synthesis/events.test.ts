import { describe, expect, it } from 'vitest'
import { chainEvents } from './events'
import type { ChainAttempt, ChainFrame, ChainTrace } from './types'

const ID = '0123456789abcdef0123'
const OTHER_ID = 'fedcba9876543210fedc'

type Run = readonly [phase: string, first: number, last: number]

// Phase runs copied from the retry case's view traces. Only phase boundaries
// matter here; the dynamics stay in the worker.
const RETRY_FIRST_RUNS: readonly Run[] = [
  ['initial', 0, 0], ['approach', 1, 219], ['settle', 220, 244], ['descend', 245, 286],
  ['close', 287, 326], ['lift', 327, 368], ['transfer', 369, 473], ['lower', 474, 515],
  ['release', 516, 555], ['retract', 556, 597], ['observe', 598, 657],
]
const RETRY_SECOND_RUNS: readonly Run[] = [
  ['initial', 0, 0], ['approach', 1, 282], ['settle', 283, 307], ['descend', 308, 349],
  ['close', 350, 389], ['lift', 390, 431], ['transfer', 432, 536], ['lower', 537, 578],
  ['release', 579, 618], ['retract', 619, 660], ['observe', 661, 720],
]

function frame(t_ms: number, phase: string): ChainFrame {
  return {
    t_ms, phase, valid: true,
    encoder_mm: [0, 0, 140], tcp_mm: [0, 0, 140], block_mm: [-80, 0, 15],
    half_extent_mm: [15, 15, 15], quat_wxyz: [1, 0, 0, 0], finger_offsets_mm: [-21, 21],
    contact_n: 0, gap_mm: 42, touch: false, finger_n: [0, 0],
    joints_si: [], command_si: [], effort_si: [],
  }
}

function timeline(runs: readonly Run[], step = 10): ChainFrame[] {
  const frames: ChainFrame[] = []
  for (const [phase, first, last] of runs) {
    for (let index = first; index <= last; index++) frames.push(frame(index * step, phase))
  }
  return frames
}

function run(frames: ChainFrame[], id = ID): ChainTrace {
  return { id, axes: [], frames }
}

function attempt(metrics: ChainAttempt['metrics'], id = ID): ChainAttempt {
  return {
    id, choice: 'minimum_actuators',
    assembly: { base_mm: [0, -150], links_mm: [], stroke_mm: 100, opening_mm: 42,
      pad_friction: 1.1, grip_force_n: 1 },
    metrics, final_mm: [80, 0, 15], verdict: 'pass', reason: 'verified',
  }
}

function expected(runs: readonly Run[]) {
  return runs.map(([phase, first, last]) => ({ phase, first, last }))
}

describe('chain events', () => {
  it('anchors the retry slip at 5080 ms on frame 508 of the first attempt', () => {
    const frames = timeline(RETRY_FIRST_RUNS)
    const { segments, events } = chainEvents(attempt({ sample_ms: 10, samples: 658,
      unloaded_at_ms: 5080 }), run(frames))

    expect(segments).toEqual(expected(RETRY_FIRST_RUNS))
    expect(events).toEqual([{ label: 'unload', ms: 5080, index: 508 }])
    expect(frames[508]?.t_ms).toBe(5080)
    expect(frames[508]?.phase).toBe('lower')
    expect(segments.at(-1)).toEqual({ phase: 'observe', first: 598, last: 657 })
  })

  it('treats a 400 ms hold as a duration, not a seek to frame 40', () => {
    const frames = timeline(RETRY_SECOND_RUNS)
    const { events } = chainEvents(attempt({ sample_ms: 10, samples: 721,
      first_touch_ms: 3840, pickup_ms: 3970, lifted_ms: 4060, release_ms: 5840,
      withdrawn_at_ms: 6420, withdrawn_ms: 780, hold_ms: 400 }), run(frames))

    expect(events).toEqual([
      { label: 'touch', ms: 3840, index: 384 },
      { label: 'lift', ms: 3970, index: 397 },
      { label: 'release', ms: 5840, index: 584 },
      { label: 'withdraw', ms: 6420, index: 642 },
    ])
    // Frame 40 is a real sample at 400 ms, but 400 is a dwell length.
    expect(frames[40]?.t_ms).toBe(400)
    expect(events.some(event => event.ms === 400 || event.index === 40)).toBe(false)
    expect(events.some(event => event.ms === 780 || event.index === 78)).toBe(false)
  })

  it('locates events by recorded milliseconds instead of a sample count', () => {
    const frames = timeline([['initial', 0, 0], ['observe', 1, 24]], 20)
    const { events } = chainEvents(attempt({ sample_ms: 20, samples: 25,
      withdrawn_at_ms: 400 }), run(frames))

    expect(events).toEqual([{ label: 'withdraw', ms: 400, index: 20 }])
    expect(frames[20]?.t_ms).toBe(400)
  })

  it('omits an event when no sample has that exact millisecond', () => {
    const frames = timeline(RETRY_FIRST_RUNS)
    const { events } = chainEvents(attempt({ sample_ms: 10, samples: 658,
      first_touch_ms: 3845, unloaded_at_ms: 5085 }), run(frames))

    expect(events).toEqual([])
    // Neighbouring samples exist, but a seek must not snap to either of them.
    expect(frames[384]?.t_ms).toBe(3840)
    expect(frames[385]?.t_ms).toBe(3850)
    expect(frames[508]?.t_ms).toBe(5080)
    expect(frames[509]?.t_ms).toBe(5090)
  })

  it('omits absent and non-numeric metrics', () => {
    const frames = timeline([['initial', 0, 0], ['observe', 1, 50]])
    const { events } = chainEvents(attempt({ sample_ms: 10, samples: 51,
      unloaded_at_ms: null, release_ms: '5840' }), run(frames))

    expect(events).toEqual([])
  })

  it('keeps the initial frame out of the phase that actually moved', () => {
    const frames = [frame(0, 'approach'), frame(10, 'approach'), frame(20, 'approach'),
      frame(30, 'close')]
    const { segments } = chainEvents(attempt({}), run(frames))

    expect(segments).toEqual([
      { phase: 'initial', first: 0, last: 0 },
      { phase: 'approach', first: 1, last: 2 },
      { phase: 'close', first: 3, last: 3 },
    ])
  })

  it('splits a repeated phase around the phase that interrupts it', () => {
    const frames = [frame(0, 'initial'), frame(10, 'approach'), frame(20, 'approach'),
      frame(30, 'close'), frame(40, 'approach'), frame(50, 'approach')]
    const { segments } = chainEvents(attempt({}), run(frames))

    expect(segments).toEqual([
      { phase: 'initial', first: 0, last: 0 },
      { phase: 'approach', first: 1, last: 2 },
      { phase: 'close', first: 3, last: 3 },
      { phase: 'approach', first: 4, last: 5 },
    ])
    expect(segments.at(-1)?.last).toBe(frames.length - 1)
  })

  it('anchors an event on the last frame of the trace', () => {
    const frames = timeline([['initial', 0, 0], ['observe', 1, 50]])
    const { segments, events } = chainEvents(attempt({ withdrawn_at_ms: 500 }), run(frames))

    expect(segments.at(-1)).toEqual({ phase: 'observe', first: 1, last: 50 })
    expect(events).toEqual([{ label: 'withdraw', ms: 500, index: 50 }])
  })

  it('returns no segments or events for an empty trace', () => {
    expect(chainEvents(attempt({ unloaded_at_ms: 5080 }), run([]))).toEqual({ segments: [], events: [] })
  })

  it('never anchors one attempt inside another attempt\'s trace', () => {
    const frames = timeline([['initial', 0, 0], ['observe', 1, 50]])
    const { segments, events } = chainEvents(attempt({ withdrawn_at_ms: 500 }, OTHER_ID), run(frames))

    expect(segments).toEqual([{ phase: 'initial', first: 0, last: 0 },
      { phase: 'observe', first: 1, last: 50 }])
    expect(events).toEqual([])
  })
})
