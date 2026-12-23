import { describe, expect, it } from 'vitest'
import { chainChanges, choiceMatches, peerFrame } from './changes'
import type { ChainAssembly, ChainAttempt, ChainFrame, ChainTrace } from './types'

function assembly(overrides: Partial<ChainAssembly> = {}): ChainAssembly {
  return {
    base_mm: [0, -150],
    links_mm: [170],
    stroke_mm: 0,
    grip_force_n: 1,
    pad_friction: 1.1,
    opening_mm: 42,
    ...overrides,
  }
}

function attempt(overrides: Partial<ChainAttempt> = {}): ChainAttempt {
  return {
    id: 'ed5c522e3e64562fb73b',
    choice: 'minimum_actuators',
    assembly: assembly(),
  metrics: { sample_ms: 10, samples: 658 },
    final_mm: [80, 0.6, 15],
    verdict: 'fail',
    reason: 'slip',
    ...overrides,
  }
}

// Fields taken from cases/retry.json: the first attempt slipped with one 170 mm
// link; the second cut 70 mm, added the 100 mm reach and kept 1 N per finger.
const retryFirst = attempt({ metrics: { sample_ms: 10, samples: 658, unloaded_at_ms: 5080 } })
const retrySecond = attempt({
  id: '4a3bcdadf183cecf341d',
  choice: 'change_chain',
  assembly: assembly({ links_mm: [70], stroke_mm: 100 }),
  metrics: { sample_ms: 10, samples: 721 },
  final_mm: [80, 0.5, 15],
  verdict: 'pass',
  reason: 'verified',
})

// Fields taken from cases/polar.json: only the grip force rose from 1 to 6 N.
const polarFirst = attempt({
  id: '79fa2ccedd61c71874f6',
  assembly: assembly({ links_mm: [74.54225849346628], stroke_mm: 100 }),
  metrics: { sample_ms: 10, samples: 731 },
  final_mm: [-80, 0.1, 15],
  reason: 'no_grasp',
})
const polarSecond = attempt({
  id: '878290ee1b49477f848e',
  choice: 'increase_grip',
  assembly: assembly({ links_mm: [74.54225849346628], stroke_mm: 100, grip_force_n: 6 }),
  metrics: { sample_ms: 10, samples: 731 },
  final_mm: [80, 0.5, 15],
  verdict: 'pass',
  reason: 'verified',
})

describe('real retry and polar attempts', () => {
  it('states the retry cut and reach while keeping 1 N per finger', () => {
    expect(chainChanges(retryFirst, retrySecond)).toEqual({
      structure: ['第 1 杆 170 → 70 mm', '行程 无 → 100 mm'],
      control: ['每指夹持力 1 N 不变'],
      outcome: [
        '未通过（夹指失载） → 通过',
        '采样 658 → 721 帧',
        '终点 [80, 0.6, 15] → [80, 0.5, 15] mm',
      ],
    })
    expect(choiceMatches(retryFirst, retrySecond)).toBe(true)
  })

  it('states polar as a grip-only change', () => {
    expect(chainChanges(polarFirst, polarSecond)).toEqual({
      structure: ['结构未变'],
      control: ['每指夹持力 1 → 6 N'],
      outcome: ['未通过（未能抓起） → 通过', '终点 [-80, 0.1, 15] → [80, 0.5, 15] mm'],
    })
    expect(choiceMatches(polarFirst, polarSecond)).toBe(true)
  })

  it('does not announce a cause for either result', () => {
    const lines = [
      ...Object.values(chainChanges(retryFirst, retrySecond)),
      ...Object.values(chainChanges(polarFirst, polarSecond)),
    ].flat()
    expect(lines.join()).not.toMatch(/因为|因此|所以|导致/)
  })
})

describe('choice verification', () => {
  it('rejects increase_grip when the clamp force did not rise', () => {
    const next = attempt({
      choice: 'increase_grip',
      assembly: assembly(),
      verdict: 'pass',
      reason: 'verified',
    })
    expect(choiceMatches(retryFirst, next)).toBe(false)
    expect(chainChanges(retryFirst, next).control).toEqual([
      '每指夹持力 1 N 不变',
      '选型依据与实际字段不符（increase_grip）：每指夹持力没有增加',
    ])
  })

  it('rejects increase_grip that also alters the chain', () => {
    const next = attempt({
      choice: 'increase_grip',
      assembly: assembly({ links_mm: [70], stroke_mm: 100, grip_force_n: 6 }),
      verdict: 'pass',
      reason: 'verified',
    })
    expect(chainChanges(retryFirst, next).control).toEqual([
      '每指夹持力 1 → 6 N',
      '选型依据与实际字段不符（increase_grip）：杆或行程也变了',
    ])
  })

  it('rejects change_chain that only alters the grip', () => {
    const next = attempt({
      choice: 'change_chain',
      assembly: assembly({ grip_force_n: 6 }),
      verdict: 'pass',
      reason: 'verified',
    })
    expect(choiceMatches(retryFirst, next)).toBe(false)
    expect(chainChanges(retryFirst, next).structure).toEqual([
      '结构未变',
      '选型依据与实际字段不符（change_chain）：杆与行程都没有变',
    ])
  })

  it('leaves labels without a field contract unflagged', () => {
    const next = attempt({ choice: 'next_untried', assembly: assembly({ grip_force_n: 14 }) })
    expect(choiceMatches(retryFirst, next)).toBe(true)
    expect(chainChanges(retryFirst, next).control).toEqual(['每指夹持力 1 → 14 N'])
  })
})

describe('structure lines', () => {
  it('adds and removes links in order and drops the reach', () => {
    const previous = attempt({ assembly: assembly({ links_mm: [120, 60], stroke_mm: 100 }) })
    const next = attempt({ assembly: assembly({ links_mm: [100, 80, 70], stroke_mm: 0 }) })
    expect(chainChanges(previous, next).structure).toEqual([
      '杆数 2 → 3',
      '第 1 杆 120 → 100 mm',
      '第 2 杆 60 → 80 mm',
      '第 3 杆 无 → 70 mm',
      '行程 100 mm → 无',
    ])
  })

  it('reports base, opening and pad separately from the links', () => {
    const next = attempt({
      assembly: assembly({ base_mm: [0, -100], opening_mm: 60, pad_friction: 0.35 }),
    })
    expect(chainChanges(attempt(), next).structure).toEqual([
      '底座 [0, -150] → [0, -100] mm',
      '开口 42 → 60 mm',
      '垫摩擦 1.1 → 0.35',
    ])
  })

  it('keeps a reach-only change without inventing link lines', () => {
    const previous = attempt({ assembly: assembly({ links_mm: [], stroke_mm: 250 }) })
    const next = attempt({ assembly: assembly({ links_mm: [], stroke_mm: 300 }) })
    expect(chainChanges(previous, next).structure).toEqual(['行程 250 mm → 300 mm'])
  })
})

describe('outcome lines', () => {
  it('reports an unchanged pass without repeating equal fields', () => {
    expect(chainChanges(retrySecond, retrySecond).outcome).toEqual(['仍通过'])
  })

  it('reports an unknown transition with its reason', () => {
    const next = attempt({ verdict: 'unknown', reason: 'missing_observation' })
    expect(chainChanges(attempt(), next).outcome).toEqual([
      '未通过（搬运中滑移） → 未知（缺少观测数据）',
    ])
  })

  it('omits positions equal at the displayed precision and unknown samples', () => {
    const previous = attempt({ final_mm: [80, 0.5, 15] })
    const next = attempt({
      final_mm: [80, 0.50001, 15],
      metrics: { sample_ms: 10, samples: 'pending' },
    })
    expect(chainChanges(previous, next).outcome).toEqual(['仍未通过（搬运中滑移）'])
  })

  it('does not repeat a generic reason when the code is unknown', () => {
    const next = attempt({ verdict: 'fail', reason: 'unreachable' })
    expect(chainChanges(attempt(), next).outcome[0]).toBe('未通过（搬运中滑移） → 未通过')
  })
})

function frame(phase: string, index: number): ChainFrame {
  return {
    t_ms: index * 10,
    phase,
    valid: true,
    encoder_mm: [0, 0, 0],
    tcp_mm: [0, 0, 0],
    block_mm: [0, 0, 0],
    half_extent_mm: [15, 15, 15],
    quat_wxyz: [1, 0, 0, 0],
    gap_mm: 30,
    finger_offsets_mm: [-15, 15],
    contact_n: 0,
    finger_n: [0, 0],
    touch: false,
    joints_si: [],
    command_si: [],
    effort_si: [],
  }
}

function trace(phases: string[], id = 'trace'): ChainTrace {
  return { id, axes: [], frames: phases.map(frame) }
}

describe('peerFrame', () => {
  const steps = ['initial', 'approach', 'approach', 'approach', 'approach', 'lift']
  const fewer = ['initial', 'approach', 'approach', 'lift', 'lift']

  it('aligns both ends of a phase with different frame counts', () => {
    const a = trace(steps)
    const b = trace(fewer)
    expect(peerFrame(a, b, 1)).toBe(1)
    expect(peerFrame(a, b, 2)).toBe(1)
    expect(peerFrame(a, b, 3)).toBe(2)
    expect(peerFrame(a, b, 4)).toBe(2)
    expect(peerFrame(a, b, 5)).toBe(3)
  })

  it('returns null when the other trial lacks the phase', () => {
    const a = trace(['initial', 'approach', 'lift'])
    const b = trace(['initial', 'approach', 'settle'])
    expect(peerFrame(a, b, 1)).toBe(1)
    expect(peerFrame(a, b, 2)).toBeNull()
  })

  it('matches a repeated phase by occurrence, not by nearest time', () => {
    const a = trace(['lift', 'lift', 'transfer', 'lift'])
    const b = trace(['lift', 'transfer', 'lift', 'lift'])
    expect(peerFrame(a, b, 1)).toBe(0)
    expect(peerFrame(a, b, 3)).toBe(2)
  })

  it('treats a missing later occurrence as incomparable', () => {
    const a = trace(['lift', 'lift', 'transfer', 'lift'])
    expect(peerFrame(a, trace(['lift', 'transfer']), 0)).toBe(0)
    expect(peerFrame(a, trace(['lift', 'transfer']), 2)).toBe(1)
    expect(peerFrame(a, trace(['lift', 'transfer']), 3)).toBeNull()
  })

  it('prefers the earlier frame when two peers tie', () => {
    expect(peerFrame(trace(Array(7).fill('lift')), trace(Array(4).fill('lift')), 5)).toBe(2)
    expect(peerFrame(trace(['lift', 'lift', 'lift']), trace(['lift', 'lift']), 1)).toBe(0)
  })

  it('returns null for an invalid index or an empty trace', () => {
    const a = trace(['lift', 'lift'])
    for (const index of [-1, 2, 1.5, Number.NaN])
      expect(peerFrame(a, trace(['lift']), index)).toBeNull()
    expect(peerFrame(a, trace([]), 0)).toBeNull()
    expect(peerFrame(trace([]), a, 0)).toBeNull()
  })

  it('does not mutate the frozen inputs', () => {
    const previous = deepFreeze(attempt())
    const next = deepFreeze(attempt({ assembly: assembly({ links_mm: [70], stroke_mm: 100 }) }))
    expect(() => chainChanges(previous, next)).not.toThrow()
    const a = deepFreeze(trace(['lift', 'lift']))
    const b = deepFreeze(trace(['lift']))
    expect(peerFrame(a, b, 1)).toBe(0)
  })
})

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}
