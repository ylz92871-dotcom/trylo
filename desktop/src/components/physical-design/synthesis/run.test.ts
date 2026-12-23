import { describe, expect, it } from 'vitest'
import { makeChainRun } from './fixtures.test-support'
import { readChainRun } from './run'
import { CHAIN_PHASES } from './result'
import { DEFAULT_CHAIN, type ChainFrame, type ChainInput, type ChainRun } from './types'

const input: ChainInput = { ...DEFAULT_CHAIN, resources: {
  ...DEFAULT_CHAIN.resources, base_mm: [-120, 0], hinges: 0, stroke_mm: 250,
} }

// Small synthetic transport for the decoder. No large recorded traces in tests.
function sample(index: number): ChainFrame {
  const held = index >= 4 && index < 8
  const up = index === 5 || index === 6
  const x = index === 0 ? -120 : index < 6 ? -80 : 80
  const z = index === 0 ? 140 : up || index < 3 || index > 8 ? 60 : 15
  const half = held ? 15 : 21
  const q = [(x + 120) / 1000, z / 1000, half / 1000, half / 1000]
  return { t_ms: index * 10, phase: CHAIN_PHASES[index] ?? 'observe', valid: true,
    encoder_mm: [x, 0, z], tcp_mm: [x, 0, z], block_mm: [index < 6 ? -80 : 80, 0, up ? 60 : 15],
    half_extent_mm: [15, 15, 15], quat_wxyz: [1, 0, 0, 0], gap_mm: half * 2,
    finger_offsets_mm: [-half, half], finger_n: held ? [1, 1] : [0, 0], touch: held, contact_n: held ? 2 : 0,
    joints_si: q, command_si: [...q], effort_si: [0, 0, 0, 0] }
}

function linear(): ChainRun {
  const run = makeChainRun('linear')
  const attempt = run.result.attempts[0]!
  attempt.assembly.base_mm = [-120, 0]
  for (const p of run.result.probes!) {
    p.observed_mm = [-120, 0, p.observed_mm[2]]
    p.command_mm = [...p.observed_mm]
  }
  run.traces[0]!.frames = Array.from({ length: 51 }, (_, i) => sample(i))
  attempt.metrics = { sample_ms: 10, samples: 51, contact_samples: 4, loaded_samples: 2, first_touch_ms: 40,
    last_touch_ms: 70, pickup_ms: 50, lifted_ms: 50, release_ms: 80, withdrawn_at_ms: 90, withdrawn_ms: 410,
    hold_ms: 400, min_carry_finger_n: 1, min_margin_mm: 30, peak_bottom_mm: 45 }
  return run
}

describe('readChainRun', () => {
  it.each(['early pickup', 'late withdrawal', 'force', 'minimum load', 'count', 'rotation', 'extent', 'drift'])(
    'rejects a passing summary contradicted by the capture (%s)', fault => {
      const run = linear()
      const m = run.result.attempts[0]!.metrics
      const frames = run.traces[0]!.frames
      const high = frames[5]!
      switch (fault) {
        case 'early pickup': m.pickup_ms = 40; break
        case 'late withdrawal': m.withdrawn_at_ms = 100; m.withdrawn_ms = 400; break
        case 'force': high.finger_n = [0, 2]; break
        case 'minimum load': m.min_carry_finger_n = 0.5; break
        case 'count': m.loaded_samples = 1; break
        case 'rotation': high.quat_wxyz = [Math.cos(0.3), 0, 0, Math.sin(0.3)]; break
        case 'extent': high.half_extent_mm[0] = 8; break
        case 'drift': frames[40]!.block_mm[0] += 2; break
      }
      expect(readChainRun(run, input)).toBeUndefined()
    })

  it('binds an unload marker to the first airborne loss of either finger, even with contact', () => {
    const run = makeChainRun('retry')
    const f = run.traces[0]!.frames[6]!
    const m = run.result.attempts[0]!.metrics
    f.block_mm[2] = 17
    f.touch = true
    f.finger_n = [0.762, 0.0004]
    f.contact_n = 0.7624
    m.contact_samples = 3
    delete m.first_touch_ms
    delete m.last_touch_ms
    expect(readChainRun(run, DEFAULT_CHAIN)).toEqual(run)
    m.unloaded_at_ms = 50
    expect(readChainRun(run, DEFAULT_CHAIN)).toBeUndefined()
  })

  it('keeps a complete zero-hinge recording', () => {
    const run = linear()
    expect(readChainRun(run, input)).toEqual(run)
  })

  it('allows failure and missing observations without fabricating a trace', () => {
    for (const kind of ['blind', 'blocked'] as const) {
      const run = makeChainRun(kind)
      const initial = kind === 'blind'
        ? { ...input, world: { ...input.world, blind: true } }
        : { ...DEFAULT_CHAIN, resources: { ...DEFAULT_CHAIN.resources, bar_mm: 0, stroke_mm: 0 } }
      expect(readChainRun(run, initial)).toEqual(run)
      expect(readChainRun({ ...run, traces: linear().traces }, initial)).toBeUndefined()
    }
  })

  it('rejects partial, injected and public model envelopes', () => {
    const run = linear()
    for (const bad of [null, run.result, { ...run, traces: [] }, { ...run, xml: 'x' },
      { ...run, result: { ...run.result, last_model: {} } }, { ...run, traces: [...run.traces, ...run.traces] }]) {
      expect(readChainRun(bad, input)).toBeUndefined()
    }
  })

  it('keeps independently verified attempt order', () => {
    const run = linear()
    const earlier = structuredClone(run.result.attempts[0]!)
    earlier.id = '0123456789abcdefabcd'
    earlier.reason = 'slip'
    earlier.verdict = 'fail'
    run.result.attempts[0]!.choice = 'next_untried'
    run.result.attempts.unshift(earlier)
    run.traces.unshift({ ...structuredClone(run.traces[0]!), id: earlier.id })
    expect(readChainRun(run, input)).toEqual(run)
    run.traces.reverse()
    expect(readChainRun(run, input)).toBeUndefined()
  })

  it.each(['clipped', 'repeated', 'partial phase', 'wrong axis', 'short axis list', 'reversed', 'unknown key',
    'invalid', 'foreign', 'NaN', 'hole', 'nonunit', 'force', 'jaw', 'gap', 'wrong joint', 'wrong tcp',
    'wrong encoder', 'lost sample', 'stationary', 'fake finish', 'contact count', 'no lift', 'release', 'unstable'])(
    'refuses %s', fault => {
      const run = linear()
      const trace = run.traces[0]!
      const f = trace.frames[5]!
      switch (fault) {
        case 'clipped': trace.frames.pop(); break
        case 'repeated': f.t_ms -= 10; break
        case 'partial phase': f.phase = 'close'; break
        case 'wrong axis': trace.axes[0] = 'wrist'; break
        case 'short axis list': trace.axes.pop(); break
        case 'reversed': trace.axes.reverse(); break
        case 'unknown key': Object.assign(f, { command: 'unexpected' }); break
        case 'invalid': Object.assign(f, { valid: false }); break
        case 'foreign': trace.id = 'another'; break
        case 'NaN': f.command_si[0] = NaN; break
        case 'hole': delete f.effort_si[1]; break
        case 'nonunit': f.quat_wxyz[0] = 2; break
        case 'force': f.contact_n = 1; break
        case 'jaw': f.finger_offsets_mm[0] = 0; break
        case 'gap': f.gap_mm = 5; break
        case 'wrong joint': f.joints_si[0] = 1; break
        case 'wrong tcp': f.tcp_mm[0]++; break
        case 'wrong encoder': f.encoder_mm[0]++; break
        case 'lost sample': f.effort_si.pop(); break
        case 'stationary': trace.frames.forEach(row => { row.block_mm = [-80, 0, 15] }); break
        case 'fake finish': trace.frames.at(-1)!.block_mm[0] = -80; break
        case 'contact count': run.result.attempts[0]!.metrics.contact_samples = 3; break
        case 'no lift': f.block_mm[2] = 15; break
        case 'release': run.result.attempts[0]!.metrics.release_ms = 90; break
        case 'unstable': trace.frames[40]!.block_mm[0] = 5; break
      }
      expect(readChainRun(run, input)).toBeUndefined()
    })

  it('pairs two attempts with their own traces in order', () => {
    const run = makeChainRun('retry')
    expect(readChainRun(run, DEFAULT_CHAIN)).toEqual(run)
    const swappedTraces = structuredClone(run)
    swappedTraces.traces.reverse()
    expect(readChainRun(swappedTraces, DEFAULT_CHAIN)).toBeUndefined()
    // The fixture's first trial is the only minimum_actuators attempt, so a
    // consistent swap cannot describe the same search either.
    const swappedAll = structuredClone(run)
    swappedAll.result.attempts.reverse()
    swappedAll.traces.reverse()
    expect(readChainRun(swappedAll, DEFAULT_CHAIN)).toBeUndefined()
  })

  it('refuses a duplicated time stamp and any wrong-length actuator vector', () => {
    const duplicate = structuredClone(makeChainRun('retry'))
    duplicate.traces[0]!.frames[5]!.t_ms = duplicate.traces[0]!.frames[4]!.t_ms
    expect(readChainRun(duplicate, DEFAULT_CHAIN)).toBeUndefined()
    const short = structuredClone(makeChainRun('retry'))
    short.traces[1]!.frames[3]!.command_si.pop()
    expect(readChainRun(short, DEFAULT_CHAIN)).toBeUndefined()
    const long = structuredClone(makeChainRun('retry'))
    long.traces[1]!.frames[3]!.effort_si.push(0)
    expect(readChainRun(long, DEFAULT_CHAIN)).toBeUndefined()
  })

  it('refuses a dropped wrist axis even when every vector shrinks with it', () => {
    const run = structuredClone(makeChainRun('retry'))
    for (const trace of run.traces) {
      const wrist = trace.axes.indexOf('wrist')
      trace.axes.splice(wrist, 1)
      for (const f of trace.frames) {
        f.joints_si.splice(wrist, 1)
        f.command_si.splice(wrist, 1)
        f.effort_si.splice(wrist, 1)
      }
    }
    expect(readChainRun(run, DEFAULT_CHAIN)).toBeUndefined()
  })
})
