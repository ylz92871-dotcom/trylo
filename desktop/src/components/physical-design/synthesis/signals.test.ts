import { describe, expect, it } from 'vitest'
import { chainSignal } from './signals'
import type { ChainFrame, ChainTrace } from './types'

function frame(t_ms: number, joints_si: number[], command_si: number[], effort_si: number[]): ChainFrame {
  return {
    t_ms,
    phase: 'transfer',
    valid: true,
    encoder_mm: [0, 0, 0],
    tcp_mm: [0, 0, 0],
    block_mm: [0, 0, 0],
    half_extent_mm: [15, 15, 15],
    quat_wxyz: [1, 0, 0, 0],
    gap_mm: 42,
    finger_offsets_mm: [-21, 21],
    touch: false,
    contact_n: 0,
    finger_n: [0, 0],
    joints_si,
    command_si,
    effort_si,
  }
}

function trace(axes: string[], frames: ChainFrame[], id = '0123456789abcdef0123'): ChainTrace {
  return { id, axes, frames }
}

const FIVE = ['turn_0', 'wrist', 'z', 'left', 'right']

describe('chainSignal pairing', () => {
  it('selects the named column, not a position in a fixed list', () => {
    const signal = chainSignal(trace(FIVE, [
      frame(0, [0.1, -0.2, 0.14, 0.0201, 0.0202], [0.1, -0.2, 0.14, 0.02, 0.02], [1, 2, 3, 4, 5]),
      frame(10, [0.11, -0.21, 0.139, 0.0202, 0.0203], [0.1, -0.2, 0.14, 0.02, 0.02], [6, 7, 8, 9, 10]),
    ]), 'z')

    expect(signal?.positionUnit).toBe('mm')
    expect(signal?.rows.map(row => row.actual)).toEqual([140, 139])
    expect(signal?.rows.map(row => row.effort)).toEqual([3, 8])
    expect(signal?.rows.map(row => row.ms)).toEqual([0, 10])
  })

  it('rejects a missing, duplicated or undriven axis', () => {
    const frames = [frame(0, [0, 0.14, 0.02, 0.02], [0, 0.14, 0.02, 0.02], [0, 0, 0, 0])]

    expect(chainSignal(trace(['reach', 'z', 'left', 'right'], frames), 'wrist')).toBeUndefined()
    expect(chainSignal(trace(['reach', 'z', 'z', 'right'], frames), 'z')).toBeUndefined()
    expect(chainSignal(trace(['x', 'z', 'left', 'right'], frames), 'x')).toBeUndefined()
    expect(chainSignal(trace(['reach', 'z', 'left', 'right'], frames), '')).toBeUndefined()
  })
})

describe('chainSignal units', () => {
  const mixed = trace(['turn_0', 'reach', 'wrist', 'z', 'left', 'right'], [
    frame(0,
      [0.2, 0.05, -0.3, 0.14, 0.0205, 0.0195],
      [0.1, 0.04, -0.25, 0.14, 0.021, 0.019],
      [0.5, -2, 0.08, 0, 0.5, -0.5]),
  ])

  it('reports rotary joints in radians and N·m', () => {
    const wrist = chainSignal(mixed, 'wrist')
    const turn = chainSignal(mixed, 'turn_0')

    expect(wrist).toMatchObject({ positionUnit: 'rad', effortUnit: 'N·m', peakMs: 0 })
    expect(wrist?.peakError).toBeCloseTo(0.05, 12)
    expect(wrist?.rows[0]).toEqual({ ms: 0, command: -0.25, actual: -0.3, effort: 0.08 })
    expect(turn).toMatchObject({ positionUnit: 'rad', effortUnit: 'N·m' })
    expect(turn?.peakError).toBeCloseTo(0.1, 12)
  })

  it('reports slides in millimetres and newtons', () => {
    const reach = chainSignal(mixed, 'reach')
    const z = chainSignal(mixed, 'z')

    expect(reach).toMatchObject({ positionUnit: 'mm', effortUnit: 'N', peakError: 10 })
    expect(reach?.rows[0]?.actual).toBeCloseTo(50, 12)
    expect(reach?.rows[0]?.effort).toBe(-2)
    expect(z).toMatchObject({ positionUnit: 'mm', effortUnit: 'N', peakError: 0, peakMs: 0 })
  })

  it('keeps the wrist separate from the jaws and each jaw separate from the other', () => {
    const wrist = chainSignal(mixed, 'wrist')
    const left = chainSignal(mixed, 'left')
    const right = chainSignal(mixed, 'right')

    expect(wrist?.positionUnit).toBe('rad')
    expect(left?.positionUnit).toBe('mm')
    expect(right?.positionUnit).toBe('mm')
    // Left measures 20.5 mm and right 19.5 mm. Averaging, mirroring or reusing
    // the right column for the left would erase the difference.
    expect(left?.rows[0]?.actual).toBeCloseTo(20.5, 12)
    expect(right?.rows[0]?.actual).toBeCloseTo(19.5, 12)
    expect(left?.rows[0]?.command).toBeCloseTo(21, 12)
    expect(right?.rows[0]?.command).toBeCloseTo(19, 12)
    expect(left?.peakError).toBeCloseTo(0.5, 12)
    expect(right?.peakError).toBeCloseTo(0.5, 12)
  })
})

describe('chainSignal peak error', () => {
  it('finds the hand-computed peak and its sample time', () => {
    const signal = chainSignal(trace(FIVE, [
      frame(0, [0, 0, 0.14, 0.02, 0.02], [0, 0, 0.14, 0.02, 0.02], [0, 0, 0, 0, 0]),
      frame(10, [0.22, 0, 0.14, 0.02, 0.02], [0.2, 0, 0.14, 0.02, 0.02], [0, 0, 0, 0, 0]),
      frame(20, [0.45, 0, 0.14, 0.02, 0.02], [0.5, 0, 0.14, 0.02, 0.02], [0, 0, 0, 0, 0]),
    ]), 'turn_0')

    expect(signal?.rows.map(row => row.command)).toEqual([0, 0.2, 0.5])
    expect(signal?.rows.map(row => row.actual)).toEqual([0, 0.22, 0.45])
    expect(signal?.peakError).toBeCloseTo(0.05, 12)
    expect(signal?.peakMs).toBe(20)
  })

  it('keeps the first sample when the peak repeats', () => {
    const signal = chainSignal(trace(FIVE, [
      frame(0, [0.01, 0, 0.14, 0.02, 0.02], [0, 0, 0.14, 0.02, 0.02], [0, 0, 0, 0, 0]),
      frame(10, [0.05, 0, 0.14, 0.02, 0.02], [0, 0, 0.14, 0.02, 0.02], [0, 0, 0, 0, 0]),
      frame(20, [0.05, 0, 0.14, 0.02, 0.02], [0, 0, 0.14, 0.02, 0.02], [0, 0, 0, 0, 0]),
    ]), 'turn_0')

    expect(signal?.peakError).toBeCloseTo(0.05, 12)
    expect(signal?.peakMs).toBe(10)
  })

  it('converts metres to millimetres before comparing', () => {
    const signal = chainSignal(trace(['reach', 'z', 'left', 'right'], [
      frame(0, [0.0123, 0.14, 0.021, 0.021], [0.012, 0.14, 0.021, 0.021], [0, 0, 0, 0]),
      frame(10, [0.2, 0.14, 0.021, 0.021], [0.19, 0.14, 0.021, 0.021], [0, 0, 0, 0]),
    ]), 'reach')

    expect(signal?.rows[0]?.actual).toBeCloseTo(12.3, 12)
    expect(signal?.rows[0]?.command).toBeCloseTo(12, 12)
    expect(signal?.rows[1]?.actual).toBeCloseTo(200, 12)
    expect(signal?.peakError).toBeCloseTo(10, 12)
    expect(signal?.peakMs).toBe(10)
  })

  it('preserves a continuous angle instead of wrapping it at pi', () => {
    const signal = chainSignal(trace(FIVE, [
      frame(0, [3.52, 0, 0.14, 0.02, 0.02], [3.5, 0, 0.14, 0.02, 0.02], [0, 0, 0, 0, 0]),
      frame(10, [3.75, 0, 0.14, 0.02, 0.02], [3.8, 0, 0.14, 0.02, 0.02], [0, 0, 0, 0, 0]),
      frame(20, [4.15, 0, 0.14, 0.02, 0.02], [4.2, 0, 0.14, 0.02, 0.02], [0, 0, 0, 0, 0]),
    ]), 'turn_0')

    // A wrapped display would show -2.13 rad at 20 ms and a 6.28 rad error.
    expect(signal?.rows.map(row => row.actual)).toEqual([3.52, 3.75, 4.15])
    expect(signal?.rows.map(row => row.command)).toEqual([3.5, 3.8, 4.2])
    expect(signal?.peakError).toBeCloseTo(0.05, 12)
    expect(signal?.peakMs).toBe(10)
  })

  it('keeps a negative effort signed instead of charting its magnitude', () => {
    const signal = chainSignal(trace(['reach', 'z', 'left', 'right'], [
      frame(0, [0, 0.14, 0.015, 0.015], [0, 0.14, 0.015, 0.015], [0, 0, 0, 0]),
      frame(10, [0, 0.14, 0.015, 0.015], [0, 0.14, 0.015, 0.015], [-6.032, -0.5, -1, 0.04]),
    ]), 'reach')

    expect(signal?.rows[1]?.effort).toBe(-6.032)
    expect(signal?.rows.map(row => row.effort)).toEqual([0, -6.032])
    expect(Math.min(...(signal?.rows.map(row => row.effort) ?? []))).toBe(-6.032)
  })
})

describe('chainSignal rejection', () => {
  it('rejects a trace without frames', () => {
    expect(chainSignal(trace(FIVE, []), 'turn_0')).toBeUndefined()
  })

  it('rejects a frame whose columns do not match the axis list', () => {
    const short = trace(FIVE, [
      frame(0, [0, 0, 0.14, 0.02], [0, 0, 0.14, 0.02, 0.02], [0, 0, 0, 0, 0]),
    ])
    const long = trace(FIVE, [
      frame(0, [0, 0, 0.14, 0.02, 0.02], [0, 0, 0.14, 0.02, 0.02, 0], [0, 0, 0, 0, 0]),
    ])
    const effort = trace(FIVE, [
      frame(0, [0, 0, 0.14, 0.02, 0.02], [0, 0, 0.14, 0.02, 0.02], [0, 0, 0, 0]),
    ])

    expect(chainSignal(short, 'wrist')).toBeUndefined()
    expect(chainSignal(long, 'wrist')).toBeUndefined()
    expect(chainSignal(effort, 'wrist')).toBeUndefined()
  })

  it('rejects every column when one frame is unusable', () => {
    const broken = trace(FIVE, [
      frame(0, [0, 0, 0.14, 0.02, 0.02], [0, 0, 0.14, 0.02, 0.02], [0, 0, 0, 0, 0]),
      frame(10, [Number.NaN, 0, 0.14, 0.02, 0.02], [0, 0, 0.14, 0.02, 0.02], [0, 0, 0, 0, 0]),
    ])

    expect(chainSignal(broken, 'turn_0')).toBeUndefined()
    expect(chainSignal(broken, 'z')).toBeUndefined()
  })

  it('rejects non-finite effort and time', () => {
    const effort = trace(FIVE, [
      frame(0, [0, 0, 0.14, 0.02, 0.02], [0, 0, 0.14, 0.02, 0.02], [Number.POSITIVE_INFINITY, 0, 0, 0, 0]),
    ])
    const time = trace(FIVE, [
      frame(Number.NEGATIVE_INFINITY, [0, 0, 0.14, 0.02, 0.02], [0, 0, 0.14, 0.02, 0.02], [0, 0, 0, 0, 0]),
    ])

    expect(chainSignal(effort, 'turn_0')).toBeUndefined()
    expect(chainSignal(time, 'turn_0')).toBeUndefined()
  })
})

// Verbatim slices from _workspace/artifacts/trylo-body-synthesis-20261212.
// They witness the actuator list, signs and magnitudes on recorded runs; the
// files themselves stay out of the test run.
const SHORT_AXES = ['turn_0', 'turn_1', 'turn_2', 'wrist', 'z', 'left', 'right']
const SHORT_FRAMES: ChainFrame[] = [
  frame(1100,
    [1.002127662635049, -0.000006003434865815747, -0.000002909772987583173, -1.024203218927027, 0.10018893451561464, 0.020069685216623747, 0.02007144500929946],
    [1.039198423306741, 0, 0, -1.039198423306741, 0.09973318112124424, 0.020067080589534148, 0.020067080589534148],
    [-0.4744350750439139, 0.0008226415266036084, 0.0004005512459513877, 0.08818560838466283, 1.3670207312943603, 0.011852794778292264, -0.00551667853378035]),
  frame(1110,
    [1.0197562706152332, -0.00000443268114745557, -0.0000021510662031483853, -1.041844558803098, 0.09950533445126136, 0.020053896419623986, 0.02005555943372402],
    [1.05683867409139, 0, 0, -1.05683867409139, 0.09904965739046234, 0.020051244410423986, 0.020051244410423986],
    [-0.4754505047582711, 0.0003181378520566054, 0.0001568621455601203, 0.08824151166392369, 1.367689666609749, 0.011366283232860042, -0.005028537541221567]),
  frame(1120,
    [1.0373884180493476, -0.000002859701078505433, -0.0000013912793087716792, -1.0594820732379717, 0.09882192441515217, 0.02003811576147956, 0.020039679243951034],
    [1.0744700980080912, 0, 0, -1.0744700980080912, 0.0983664756828061, 0.02003541615545637, 0.02003541615545637],
    [-0.4763074838638204, -0.00018652545570776492, -0.00008690558569360773, 0.08826797448497814, 1.367902287740435, 0.010865185558714074, -0.004527926490595746]),
]

const LINEAR_AXES = ['reach', 'z', 'left', 'right']
const LINEAR_FRAMES: ChainFrame[] = [
  frame(2540,
    [0.11500373047521338, 0.06012343124999999, 0.014996264037353805, 0.014995073843067468],
    [0.117000799904, 0.060149999999999995, 0.0149, 0.0149],
    [-5.940231568277795, 0.6376500000001215, -0.961923967552309, -0.9514548365711448]),
  frame(2550,
    [0.11800010765141332, 0.06012343124999999, 0.014995964866932261, 0.01499537301346544],
    [0.12, 0.060149999999999995, 0.0149, 0.0149],
    [-5.9775305193224995, 0.6376499999998941, -0.9589296079463452, -0.9544491959935613]),
  frame(2560,
    [0.12099968393029882, 0.06012343124999999, 0.014995664986101014, 0.014995672894286627],
    [0.12299920009600002, 0.060149999999999995, 0.0149, 0.0149],
    [-6.00528532017961, 0.6376500000001215, -0.9559298722558651, -0.9574489316042616]),
]

const POLAR_AXES = ['turn_0', 'reach', 'wrist', 'z', 'left', 'right']
const POLAR_FRAMES: ChainFrame[] = [
  frame(4650,
    [1.9911417598826484, 0.0996428642658051, -1.9808789023625155, 0.058123431250002834, 0.014978546958568376, 0.01496851105304317],
    [1.973188555725796, 0.09961636284817399, -1.973188555725796, 0.05815, 0.0144, 0.0144],
    [0.12973201590739336, -0.013625621747905825, -0.039548337194304395, 0.6376499999259977, -5.785511033370312, -5.685072654606017]),
  frame(4660,
    [1.9824905849991854, 0.09960730852921175, -1.9716377876812798, 0.05812343125000318, 0.014978556641799241, 0.014968502879299064],
    [1.9635518614453624, 0.09957928091016276, -1.9635518614453624, 0.05815, 0.0144, 0.0144],
    [0.1432091472349839, -0.018316978724215005, -0.041951584652764495, 0.6376499999171301, -5.785574721662755, -5.685024150458702]),
]

describe('recorded cases', () => {
  it('matches the short run turn, wrist and z peaks', () => {
    const run = trace(SHORT_AXES, SHORT_FRAMES, 'd33324d5e80ba431e26d')
    const turn = chainSignal(run, 'turn_0')
    const wrist = chainSignal(run, 'wrist')
    const z = chainSignal(run, 'z')

    expect(turn?.peakError).toBeCloseTo(1.05683867409139 - 1.0197562706152332, 12)
    expect(turn?.peakMs).toBe(1110)
    expect(turn?.rows.map(row => row.actual)).toEqual([1.002127662635049, 1.0197562706152332, 1.0373884180493476])

    expect(wrist?.positionUnit).toBe('rad')
    expect(wrist?.peakError).toBeCloseTo(1.039198423306741 - 1.024203218927027, 12)
    expect(wrist?.peakMs).toBe(1100)
    expect(wrist?.effortUnit).toBe('N·m')

    expect(z?.positionUnit).toBe('mm')
    expect(z?.peakError).toBeCloseTo((0.10018893451561464 - 0.09973318112124424) * 1000, 12)
    expect(z?.peakMs).toBe(1100)
  })

  it('keeps both short jaws on their own measurements', () => {
    const left = chainSignal(trace(SHORT_AXES, SHORT_FRAMES), 'left')
    const right = chainSignal(trace(SHORT_AXES, SHORT_FRAMES), 'right')

    expect(left?.rows[0]?.actual).toBeCloseTo(0.020069685216623747 * 1000, 9)
    expect(right?.rows[0]?.actual).toBeCloseTo(0.02007144500929946 * 1000, 9)
    expect(left?.rows[0]?.actual).not.toBe(right?.rows[0]?.actual)
  })

  it('matches the linear run reach peak and the two jaw peaks', () => {
    const run = trace(LINEAR_AXES, LINEAR_FRAMES, '02698f3693ae093badee')
    const reach = chainSignal(run, 'reach')
    const left = chainSignal(run, 'left')
    const right = chainSignal(run, 'right')

    expect(reach?.peakError).toBeCloseTo((0.12 - 0.11800010765141332) * 1000, 12)
    expect(reach?.peakMs).toBe(2550)
    // The jaws peak at different samples, so a shared grip width cannot fit both.
    expect(left?.peakMs).toBe(2540)
    expect(right?.peakMs).toBe(2560)
    expect(left?.rows[0]?.effort).toBeCloseTo(-0.961923967552309, 12)
  })

  it('keeps the polar jaws separate and their negative efforts signed', () => {
    const run = trace(POLAR_AXES, POLAR_FRAMES, '878290ee1b49477f848e')
    const left = chainSignal(run, 'left')
    const right = chainSignal(run, 'right')

    expect(left?.peakMs).toBe(4660)
    expect(right?.peakMs).toBe(4650)
    expect(left?.peakError).toBeCloseTo((0.014978556641799241 - 0.0144) * 1000, 12)
    expect(right?.peakError).toBeCloseTo((0.01496851105304317 - 0.0144) * 1000, 12)
    expect(left?.rows.every(row => row.effort < 0)).toBe(true)
    expect(right?.rows.every(row => row.effort < 0)).toBe(true)
    expect(left?.rows[0]?.effort).toBe(-5.785511033370312)
    expect(right?.rows[0]?.effort).toBe(-5.685072654606017)
  })
})

it('refuses sparse arrays and conversion overflow instead of drawing nonfinite samples', () => {
  for (const value of [undefined, Number.MAX_VALUE]) {
    const joint = [1]
    if (value === undefined) delete joint[0]
    else joint[0] = value
    expect(chainSignal(trace(['z'], [frame(0, joint, [1], [0])]), 'z')).toBeUndefined()
  }
})

