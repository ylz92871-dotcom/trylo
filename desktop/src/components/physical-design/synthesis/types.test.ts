import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_EXPERIMENT } from '../types'
import type { ChainAssembly, ChainAttempt, ChainFrame, ChainResult } from './types'
import { DEFAULT_CHAIN, axisNames } from './types'
import type { ChainRunKind } from './fixtures.test-support'
import { makeChainRun } from './fixtures.test-support'
import { readChainRun } from './run'

const KINDS: ChainRunKind[] = ['pivot', 'linear', 'retry', 'blind', 'blocked']

function assembly(links_mm: number[], stroke_mm: number): ChainAssembly {
  return {
    base_mm: [0, -150],
    links_mm,
    stroke_mm,
    grip_force_n: 1,
    pad_friction: 1.1,
    opening_mm: 42,
  }
}

function keys(value: object): string[] {
  return Object.keys(value).sort()
}

function head<T>(items: readonly T[]): T {
  const [first] = items
  if (first === undefined) throw new Error('expected a non-empty array')
  return first
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function mutateDeep(value: unknown): void {
  if (Array.isArray(value)) {
    value.push('mutated')
    for (const item of value) mutateDeep(item)
    return
  }
  if (!isRecord(value)) return
  for (const key of Object.keys(value)) mutateDeep(value[key])
}

// Verbatim `view.result` fields from
// _workspace/artifacts/trylo-body-synthesis-20261212/cases/linear.json.
const REAL_LINEAR_RESULT: ChainResult = {
  scope: 'simulation',
  task: {
    size_mm: 30,
    mass_g: 65,
    tray_inner_mm: 90,
    rim_mm: 12,
    hold_ms: 400,
    start_mm: [-80, 0],
    target_mm: [80, 0],
  },
  attempts: [{
    verdict: 'pass',
    reason: 'verified',
    metrics: {
      sample_ms: 10,
      axis_error_mm: 0.15,
      samples: 490,
      peak_bottom_mm: 45.1,
      contact_samples: 195,
      final_margin_mm: 30,
      min_bottom_mm: 0,
      min_finger_bottom_mm: 5,
      loaded_samples: 172,
      min_carry_finger_n: 0.912,
      first_touch_ms: 1580,
      last_touch_ms: 3520,
      pickup_ms: 1700,
      lifted_ms: 1800,
      release_ms: 3530,
      release_error_mm: 0,
      min_rim_clearance_mm: 33.1,
      withdrawn_at_ms: 4110,
      withdrawn_ms: 780,
      hold_ms: 400,
      min_margin_mm: 30,
      support_error_mm: 0,
      drift_mm: 0,
      extent_drift_mm: 0,
    },
    id: '02698f3693ae093badee',
    choice: 'minimum_actuators',
    assembly: {
      base_mm: [-120, 0],
      links_mm: [],
      stroke_mm: 250,
      grip_force_n: 1,
      pad_friction: 1.1,
      opening_mm: 42,
    },
    final_mm: [80, 0, 15],
  }],
  selected_id: '02698f3693ae093badee',
  calibration: { offset_mm: [0, 0, 0], uncertainty_mm: 0.15 },
  probes: [
    { command_mm: [-120, 0, 140], observed_mm: [-120, 0, 140] },
    { command_mm: [-120, 0, 128], observed_mm: [-120, 0, 128] },
    { command_mm: [-120, 0, 140], observed_mm: [-120, 0, 140] },
  ],
  verdict: 'pass',
  reason: 'verified',
}

// Verbatim first and first-contact frames from the same case's view trace.
const REAL_LINEAR_FRAME_0: ChainFrame = {
  t_ms: 0,
  phase: 'initial',
  valid: true,
  encoder_mm: [-120, 0, 140],
  tcp_mm: [-120, 0, 140],
  block_mm: [-80, 0, 15],
  half_extent_mm: [15, 15, 15],
  quat_wxyz: [1, 0, 0, 0],
  gap_mm: 42,
  finger_offsets_mm: [-21, 21],
  touch: false,
  contact_n: 0,
  finger_n: [0, 0],
  joints_si: [0, 0.14, 0.021, 0.021],
  command_si: [0, 0.14, 0.021, 0.021],
  effort_si: [0, 0, 0, 0],
}

const REAL_LINEAR_FRAME_CLOSE: ChainFrame = {
  t_ms: 1580,
  phase: 'close',
  valid: true,
  encoder_mm: [-79.99999999999999, 0, 14.999999999999874],
  tcp_mm: [-79.99999999999999, 0, 14.999999999999874],
  block_mm: [-80.00000000000016, 2.154851309917822e-15, 14.998381984952497],
  half_extent_mm: [15.000000000000451, 15.000000000000005, 15.000000000000457],
  quat_wxyz: [1, 1.9760608950357497e-16, 1.500721631028957e-14, 7.981700500263987e-21],
  gap_mm: 29.977265873404587,
  finger_offsets_mm: [-14.988632936702304, 14.988632936702285],
  touch: true,
  contact_n: 0.39776298153922574,
  finger_n: [0.19888149076992187, 0.19888149076930384],
  joints_si: [0.04000000000000001, 0.014999999999999866, 0.014988632936702304, 0.014988632936702285],
  command_si: [0.04, 0.015, 0.014968222045898438, 0.014968222045898438],
  effort_si: [1.1368683772161603e-13, 8.924416761146858e-12, -0.18292231003024995, -0.18292231002985204],
}

// Verbatim `view.result` from cases/blind.json: no attempts, no traces and no
// zero-filled calibration.
const REAL_BLIND_RESULT: ChainResult = {
  scope: 'simulation',
  task: {
    size_mm: 30,
    mass_g: 65,
    tray_inner_mm: 90,
    rim_mm: 12,
    hold_ms: 400,
    start_mm: [-80, 0],
    target_mm: [80, 0],
  },
  attempts: [],
  selected_id: null,
  verdict: 'unknown',
  reason: 'missing_observation',
}

describe('axisNames', () => {
  it('covers zero, one and three links with and without stroke', () => {
    expect(axisNames(assembly([], 0))).toEqual(['z', 'left', 'right'])
    expect(axisNames(assembly([], 250))).toEqual(['reach', 'z', 'left', 'right'])
    expect(axisNames(assembly([170], 0))).toEqual(['turn_0', 'wrist', 'z', 'left', 'right'])
    expect(axisNames(assembly([56.666666666666664, 56.666666666666664, 56.666666666666664], 0)))
      .toEqual(['turn_0', 'turn_1', 'turn_2', 'wrist', 'z', 'left', 'right'])
    expect(axisNames(assembly([70], 100)))
      .toEqual(['turn_0', 'reach', 'wrist', 'z', 'left', 'right'])
    expect(axisNames(assembly([50, 50, 50], 100)))
      .toEqual(['turn_0', 'turn_1', 'turn_2', 'reach', 'wrist', 'z', 'left', 'right'])
  })
})

describe('DEFAULT_CHAIN', () => {
  it('matches the worker defaults and the shared task shape', () => {
    expect(DEFAULT_CHAIN).toEqual({
      task: { start_mm: [-80, 0], target_mm: [80, 0], size_mm: 30, mass_g: 65,
        tray_inner_mm: 90, rim_mm: 12, hold_ms: 400 },
      resources: { base_mm: [0, -150], bar_mm: 420, max_link_mm: 240, hinges: 3,
        stroke_mm: 100, opening_mm: 42, pad_friction: 1.1, grip_forces_n: [1, 6, 14] },
      world: { offset_mm: [0, 0, 0], friction_scale: 1, blind: false },
    })
    expect(DEFAULT_CHAIN.task).toEqual(DEFAULT_EXPERIMENT.task)
  })
})

describe('makeChainRun', () => {
  it.each(KINDS)('can be passed through the real recording reader for %s', kind => {
    const run = makeChainRun(kind)
    const resources = { ...DEFAULT_CHAIN.resources }
    if (kind === 'linear') Object.assign(resources, { base_mm: [-120, 0], hinges: 0, stroke_mm: 250 })
    if (kind === 'blocked') Object.assign(resources, { bar_mm: 0, stroke_mm: 0 })
    const world = { ...DEFAULT_CHAIN.world, blind: kind === 'blind' }
    expect(readChainRun(run, { task: DEFAULT_CHAIN.task, resources, world })).toBeDefined()
  })

  it.each(KINDS)('keeps attempts and traces aligned for %s', (kind) => {
    const run = makeChainRun(kind)

    expect(run.result.scope).toBe('simulation')
    expect(run.result.attempts.map((attempt) => attempt.id))
      .toEqual(run.traces.map((trace) => trace.id))

    if (run.result.verdict === 'pass' && run.result.reason === 'verified') {
      const lastPass = [...run.result.attempts].reverse().find((attempt) => attempt.verdict === 'pass')
      expect(run.result.selected_id).toBe(lastPass?.id ?? null)
    } else {
      expect(run.result.selected_id).toBeNull()
    }

    run.result.attempts.forEach((attempt, index) => {
      const trace = run.traces[index]
      if (!trace) throw new Error(`missing trace ${index}`)

      expect(attempt.id).toMatch(/^[0-9a-f]{20}$/)
      expect(trace.axes).toEqual(axisNames(attempt.assembly))
      expect(typeof attempt.metrics.samples).toBe('number')
      expect(trace.frames.length).toBe(attempt.metrics.samples)
      expect(trace.frames.every((frame) => frame.valid)).toBe(true)
      expect(trace.frames[0]?.t_ms).toBe(0)
      expect(trace.frames[0]?.phase).toBe('initial')

      trace.frames.forEach((frame, frameIndex) => {
        expect(frame.t_ms).toBe(frameIndex * 10)
        expect(frame.joints_si).toHaveLength(trace.axes.length)
        expect(frame.command_si).toHaveLength(trace.axes.length)
        expect(frame.effort_si).toHaveLength(trace.axes.length)
      })
    })
  })

  it('models a zero-link slide without a wrist', () => {
    const run = makeChainRun('linear')
    expect(run.result.attempts).toHaveLength(1)
    expect(head(run.traces).axes).toEqual(['reach', 'z', 'left', 'right'])
    expect(head(run.result.attempts).assembly.links_mm).toEqual([])
  })

  it('models a turning link with a wrist', () => {
    const run = makeChainRun('pivot')
    expect(head(run.traces).axes).toEqual(['turn_0', 'wrist', 'z', 'left', 'right'])
  })

  it('keeps the failed attempt and its frames before the retry', () => {
    const run = makeChainRun('retry')
    expect(run.result.attempts).toHaveLength(2)
    expect(run.traces).toHaveLength(2)
    expect(run.result.attempts[0]?.verdict).toBe('fail')
    expect(run.result.attempts[0]?.reason).toBe('slip')
    expect(head(run.traces).frames.length).toBeGreaterThan(0)
    expect(run.result.selected_id).toBe(run.result.attempts[1]?.id)
  })

  it('leaves blind and blocked runs without invented zero-frame traces', () => {
    const blind = makeChainRun('blind')
    expect(blind.result.attempts).toEqual([])
    expect(blind.traces).toEqual([])
    expect(blind.result.selected_id).toBeNull()
    expect(blind.result.verdict).toBe('unknown')
    expect('calibration' in blind.result).toBe(false)
    expect('probes' in blind.result).toBe(false)

    const blocked = makeChainRun('blocked')
    expect(blocked.result.attempts).toEqual([])
    expect(blocked.traces).toEqual([])
    expect(blocked.result.verdict).toBe('fail')
    expect(blocked.result.reason).toBe('unreachable')
    expect(blocked.result.calibration).toEqual({ offset_mm: [0, 0, 0], uncertainty_mm: 0.15 })
  })

  it('rejects an unknown kind instead of fabricating a run', () => {
    expect(() => makeChainRun('bogus' as ChainRunKind)).toThrow('unknown chain run kind')
  })

  it.each(KINDS)('returns an isolated object graph for %s', (kind) => {
    const pristine = makeChainRun(kind)
    const mutated = makeChainRun(kind)
    mutateDeep(mutated)

    expect(mutated).not.toEqual(pristine)
    expect(makeChainRun(kind)).toEqual(pristine)
  })

  it('shares no nested arrays between two runs', () => {
    const first = makeChainRun('retry')
    const second = makeChainRun('retry')

    expect(first).not.toBe(second)
    expect(first.result.attempts[0]).not.toBe(second.result.attempts[0])
    expect(head(first.result.attempts).assembly.links_mm)
      .not.toBe(head(second.result.attempts).assembly.links_mm)
    expect(head(first.traces).frames[0]).not.toBe(head(second.traces).frames[0])
  })
})

describe('real case JSON', () => {
  it('matches the linear result, attempt and frame fields', () => {
    expect(keys(REAL_LINEAR_RESULT)).toEqual([
      'attempts', 'calibration', 'probes', 'reason', 'scope', 'selected_id', 'task', 'verdict',
    ])

    const attempt: ChainAttempt = head(REAL_LINEAR_RESULT.attempts)
    expect(keys(attempt)).toEqual(['assembly', 'choice', 'final_mm', 'id', 'metrics', 'reason', 'verdict'])
    expect(keys(attempt.assembly)).toEqual([
      'base_mm', 'grip_force_n', 'links_mm', 'opening_mm', 'pad_friction', 'stroke_mm',
    ])
    expect(attempt.id).toMatch(/^[0-9a-f]{20}$/)
    expect(REAL_LINEAR_RESULT.selected_id).toBe(attempt.id)
    expect(axisNames(attempt.assembly)).toEqual(['reach', 'z', 'left', 'right'])

    expect(keys(REAL_LINEAR_FRAME_0)).toEqual([
      'block_mm', 'command_si', 'contact_n', 'effort_si', 'encoder_mm', 'finger_n',
      'finger_offsets_mm', 'gap_mm', 'half_extent_mm', 'joints_si', 'phase', 'quat_wxyz',
      't_ms', 'tcp_mm', 'touch', 'valid',
    ])
    expect(REAL_LINEAR_FRAME_0.t_ms).toBe(0)
    expect(REAL_LINEAR_FRAME_0.phase).toBe('initial')
    expect(REAL_LINEAR_FRAME_0.valid).toBe(true)
    expect(REAL_LINEAR_FRAME_0.joints_si).toHaveLength(axisNames(attempt.assembly).length)

    expect(REAL_LINEAR_FRAME_CLOSE.phase).toBe('close')
    expect(REAL_LINEAR_FRAME_CLOSE.touch).toBe(true)
    expect(REAL_LINEAR_FRAME_CLOSE.contact_n).toBeGreaterThan(0)
    expect(REAL_LINEAR_FRAME_CLOSE.finger_n[0] + REAL_LINEAR_FRAME_CLOSE.finger_n[1])
      .toBeCloseTo(REAL_LINEAR_FRAME_CLOSE.contact_n, 12)
  })

  it('keeps the blind result free of zero-filled optional data', () => {
    expect(keys(REAL_BLIND_RESULT)).toEqual([
      'attempts', 'reason', 'scope', 'selected_id', 'task', 'verdict',
    ])
    expect(REAL_BLIND_RESULT.attempts).toEqual([])
    expect(REAL_BLIND_RESULT.selected_id).toBeNull()
    expect(REAL_BLIND_RESULT.verdict).toBe('unknown')
    expect('calibration' in REAL_BLIND_RESULT).toBe(false)
    expect('probes' in REAL_BLIND_RESULT).toBe(false)
  })
})

describe('module boundary', () => {
  it('keeps the fixture module out of production imports', () => {
    const cwd = process.cwd()
    const sourceRoot = existsSync(join(cwd, 'src')) ? join(cwd, 'src') : join(cwd, 'desktop', 'src')
    const offenders = sourceFiles(sourceRoot).filter((path) =>
      !/\.test\.(ts|tsx)$/.test(path) && readFileSync(path, 'utf8').includes('fixtures.test-support'))

    expect(offenders).toEqual([])
  })
})

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return /\.(ts|tsx)$/.test(entry.name) ? [path] : []
  })
}
