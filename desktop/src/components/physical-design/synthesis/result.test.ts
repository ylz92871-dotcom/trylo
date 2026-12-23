import { describe, expect, it } from 'vitest'
import { makeChainRun } from './fixtures.test-support'
import { readChainResult } from './result'
import { DEFAULT_CHAIN } from './types'

function retry() {
  const { result } = makeChainRun('retry')
  const [first, last] = result.attempts
  if (!first || !last) throw new Error('missing retry')
  first.metrics = { sample_ms: 10, samples: 81, unloaded_at_ms: 290 }
  last.metrics = { sample_ms: 10, samples: 81, contact_samples: 19, loaded_samples: 10,
    first_touch_ms: 120, pickup_ms: 130, lifted_ms: 160, last_touch_ms: 300, release_ms: 310,
    withdrawn_at_ms: 380, withdrawn_ms: 420, hold_ms: 400, min_margin_mm: 29, min_carry_finger_n: 0.9 }
  return { result, first, last }
}

function model(id: string) {
  return { attempt_id: id, keyframe: 'start', sample_ms: 10, timestep_ms: 1, control: 'SI',
    xml: '<opaque/>', plan: ['approach', 'settle', 'descend', 'close', 'lift', 'transfer',
      'lower', 'release', 'retract', 'observe'].map(phase => ({ phase, duration_ms: 80, ctrl: [0, 0, 0, 0, 0, 0] })) }
}

describe('synthesized chain receipts', () => {
  it('ties calibration to the three probes, their uncertainty and the requested world', () => {
    const { result } = retry()
    const shifted = structuredClone(result)
    shifted.calibration!.offset_mm[0] = 4
    for (const probe of shifted.probes!) probe.observed_mm[0] += 4
    expect(readChainResult(shifted)).toEqual(shifted)
    expect(readChainResult(shifted, DEFAULT_CHAIN)).toBeUndefined()
    for (const patch of [{ uncertainty_mm: 0 }, { offset_mm: [0.1, 0, 0] }]) {
      expect(readChainResult({ ...result, calibration: { ...result.calibration, ...patch } })).toBeUndefined()
    }
  })

  it('rejects calibration in a blind result and impossible successful summaries', () => {
    const blocked = makeChainRun('blocked').result
    expect(readChainResult(blocked, { ...DEFAULT_CHAIN, world: { ...DEFAULT_CHAIN.world, blind: true } })).toBeUndefined()
    const { result, last } = retry()
    for (const metrics of [{ contact_samples: 20 }, { loaded_samples: 21 }, { min_margin_mm: 31 }, { drift_mm: 12 }, { hold_ms: 410 }]) {
      const bad = structuredClone(result)
      Object.assign(bad.attempts[1]!.metrics, metrics)
      expect(readChainResult(bad)).toBeUndefined()
    }
    last.final_mm = [-80, 0, 15]
    expect(readChainResult(result)).toBeUndefined()
  })

  it('does not splice a different installation or an impossible stock failure into a receipt', () => {
    const { result } = retry()
    for (const probe of result.probes!) {
      probe.command_mm[0] += 10
      probe.observed_mm[0] += 10
    }
    expect(readChainResult(result, DEFAULT_CHAIN)).toBeUndefined()
    const empty = { ...makeChainRun('blind').result, reason: 'missing_grip_forces_n', verdict: 'fail' }
    const input = { ...DEFAULT_CHAIN, resources: { ...DEFAULT_CHAIN.resources, grip_forces_n: [] } }
    expect(readChainResult(empty, input)).toEqual(empty)
    expect(readChainResult(empty, DEFAULT_CHAIN)).toBeUndefined()
    expect(readChainResult(makeChainRun('blocked').result, input)).toBeUndefined()
    expect(readChainResult({ ...empty, reason: 'exhausted', verdict: 'unknown' })).toBeUndefined()
  })

  it('rejects injected model fields inside metrics', () => {
    for (const key of ['xml', 'ctrl', 'traces']) {
      const { result, first } = retry()
      first.metrics[key] = 1
      expect(readChainResult(result)).toBeUndefined()
    }
  })

  it('retains both attempts and strips the opaque final model without mutating its source', () => {
    const { result, last } = retry()
    const full = { ...result, last_model: model(last.id) }
    expect(readChainResult(full, DEFAULT_CHAIN)).toEqual(result)
    expect(full.last_model.xml).toBe('<opaque/>')
    expect(readChainResult(result)).toEqual(result)
  })

  it('can keep a failed last model and an interrupted search without selecting either', () => {
    const { result, last } = retry()
    last.verdict = 'fail'
    last.reason = 'slip'
    const failed = { ...result, verdict: 'fail', selected_id: null, reason: 'exhausted' }
    expect(readChainResult({ ...failed, last_model: model(last.id) })).toEqual(failed)
    const interrupted = { ...failed, verdict: 'unknown', reason: 'invalid_physics_feedback' }
    expect(readChainResult(interrupted)).toEqual(interrupted)
  })

  it('keeps legitimate empty runs and rejects a pass without evidence', () => {
    for (const kind of ['blocked', 'blind'] as const) {
      const { result } = makeChainRun(kind)
      expect(readChainResult(result)).toEqual(result)
      expect(readChainResult({ ...result, verdict: 'pass', reason: 'verified' })).toBeUndefined()
    }
  })

  it('rejects detached or incomplete models, invalid samples and injected data', () => {
    const { result, first, last } = retry()
    const full = model(last.id)
    for (const bad of [{ ...full, attempt_id: first.id }, { ...full, plan: full.plan.slice(1) },
      { ...full, sample_ms: 9 }, { ...full, plan: full.plan.map(p => ({ ...p, ctrl: [1] })) }]) {
      expect(readChainResult({ ...result, last_model: bad })).toBeUndefined()
    }
    for (const bad of [null, [], { ...result, traces: [] }, { ...result, selected_id: first.id },
      { ...result, selected_id: null }, { ...result, attempts: [last, first] }, { ...result, attempts: [first] },
      { ...result, verdict: 'fail', reason: 'exhausted' },
      { ...result, probes: result.probes?.slice(1) }, { ...result, calibration: { offset_mm: [0] } }]) {
      expect(readChainResult(bad)).toBeUndefined()
    }
  })

  it('checks each redesign label against the trial it produced', () => {
    const { result, first, last } = retry()
    const grip = structuredClone(last)
    grip.id = 'aaaabbbbccccddddeeee'
    grip.choice = 'increase_grip'
    grip.assembly = { ...structuredClone(first.assembly), grip_force_n: 6 }
    const regrip = { ...result, attempts: [first, grip], selected_id: grip.id }
    expect(readChainResult(regrip, DEFAULT_CHAIN)).toEqual(regrip)
    const untried = { ...result, attempts: [first, { ...structuredClone(last), choice: 'next_untried' }] }
    expect(readChainResult(untried, DEFAULT_CHAIN)).toEqual(untried)
    for (const bad of [
      { ...regrip, attempts: [first, { ...grip, assembly: { ...grip.assembly, links_mm: [160] } }] },
      { ...regrip, attempts: [first, { ...grip, assembly: { ...first.assembly, grip_force_n: 1 } }] },
      { ...result, attempts: [first, { ...structuredClone(last), choice: 'change_chain', assembly: structuredClone(first.assembly) }] },
      { ...result, attempts: [{ ...structuredClone(first), choice: 'change_chain' }, last] },
    ]) {
      expect(readChainResult(bad, DEFAULT_CHAIN)).toBeUndefined()
    }
  })

  it('requires a complete contact window before accepting a pass', () => {
    const { result } = retry()
    expect(readChainResult(result, DEFAULT_CHAIN)).toEqual(result)
    const patches: ((m: Record<string, number | string | null>) => void)[] = [
      m => { m.first_touch_ms = 140 },
      m => { m.last_touch_ms = 290 },
      m => { m.last_touch_ms = 150; m.release_ms = 160 },
      m => { delete m.first_touch_ms },
    ]
    for (const patch of patches) {
      const bad = structuredClone(result)
      patch(bad.attempts[1]!.metrics)
      expect(readChainResult(bad, DEFAULT_CHAIN)).toBeUndefined()
    }
  })

  it.each([
    'identity', 'early pass', 'incomplete point', 'nonfinite', 'wrong scope', 'unknown choice',
    'extra field', 'invalid dwell', 'bad release', 'absent measurement', 'wrong target',
  ])('rejects %s', fault => {
    const { result, first, last } = retry()
    switch (fault) {
      case 'identity': first.id = last.id; break
      case 'early pass': first.verdict = 'pass'; first.reason = 'verified'; break
      case 'incomplete point': last.final_mm.pop(); break
      case 'nonfinite': last.metrics.drift_mm = NaN; break
      case 'wrong scope': Object.assign(result, { scope: 'real' }); break
      case 'unknown choice': Object.assign(last, { choice: 'manual' }); break
      case 'extra field': Object.assign(last.assembly, { xml: '<ignored/>' }); break
      case 'invalid dwell': last.metrics.hold_ms = 390; break
      case 'bad release': last.metrics.release_ms = 110; break
      case 'absent measurement': delete last.metrics.samples; break
      case 'wrong target': result.task.target_mm[0]++; break
    }
    expect(readChainResult(result, DEFAULT_CHAIN)).toBeUndefined()
  })

  it.each([{ bar_mm: 169 }, { max_link_mm: 169 }, { hinges: 0 }, { stroke_mm: 90 },
    { opening_mm: 50 }, { grip_forces_n: [6] }, { pad_friction: 1 }, { base_mm: [0, 0] as [number, number] }])(
    'checks resources of every trial against %o', patch => {
      expect(readChainResult(retry().result, { ...DEFAULT_CHAIN, resources: { ...DEFAULT_CHAIN.resources, ...patch } })).toBeUndefined()
    })
})
