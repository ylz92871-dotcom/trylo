// Test-only builders for legal chain runs. Every call allocates a complete
// object graph, so mutating one result cannot leak into another test.
import type { ChainAssembly, ChainAttempt, ChainFrame, ChainInput, ChainResult, ChainRun, ChainTrace } from './types'
import { DEFAULT_CHAIN, axisNames } from './types'

export type ChainRunKind = 'pivot' | 'linear' | 'retry' | 'blind' | 'blocked'

const PHASES = ['approach', 'settle', 'descend', 'close', 'lift',
  'transfer', 'lower', 'release', 'retract', 'observe'] as const
const SAMPLE_MS = 10
// One sample per motion phase and a full released observation interval.
const SAMPLES = PHASES.length + 1 + DEFAULT_CHAIN.task.hold_ms / SAMPLE_MS
const IDS = {
  pivot: '0123456789abcdef0123',
  linear: '00112233445566778899',
  retryFirst: 'fedcba9876543210fedc',
  retrySecond: '89abcdef0123456789ab',
}

function task(): ChainInput['task'] {
  return {
    start_mm: [...DEFAULT_CHAIN.task.start_mm],
    target_mm: [...DEFAULT_CHAIN.task.target_mm],
    size_mm: DEFAULT_CHAIN.task.size_mm,
    mass_g: DEFAULT_CHAIN.task.mass_g,
    tray_inner_mm: DEFAULT_CHAIN.task.tray_inner_mm,
    rim_mm: DEFAULT_CHAIN.task.rim_mm,
    hold_ms: DEFAULT_CHAIN.task.hold_ms,
  }
}

function assembly(linksMm: number[], strokeMm: number): ChainAssembly {
  return {
    base_mm: linksMm.length ? [0, -150] : [-120, 0],
    links_mm: [...linksMm],
    stroke_mm: strokeMm,
    grip_force_n: 1,
    pad_friction: 1.1,
    opening_mm: 42,
  }
}

// Sparse synthetic witnesses for the reader. These samples are not a dynamics test.
function frame(index: number, body: ChainAssembly, slipped: boolean): ChainFrame {
  const phase = index === 0 ? 'initial' : PHASES[index - 1] ?? 'observe'
  const closed = index >= 4 && index < 8
  const touching = closed && !(slipped && index >= 6)
  const lifted = phase === 'lift' || phase === 'transfer'
  const half = closed ? 15 : 21
  const [bx, by] = body.base_mm
  const bar = body.links_mm[0] ?? 0
  const x = index === 0 ? bx + bar : index < 6 ? -80 : 80
  const y = index === 0 ? by : 0
  const z = index === 0 ? 140 : lifted || index < 3 || index > 8 ? 60 : 15
  const angle = Math.atan2(y - by, x - bx)
  const joints = bar ? [angle] : []
  if (body.stroke_mm) joints.push((Math.hypot(x - bx, y - by) - bar) / 1000)
  if (bar) joints.push(-angle)
  joints.push(z / 1000, half / 1000, half / 1000)

  return {
    t_ms: index * SAMPLE_MS,
    phase,
    valid: true,
    encoder_mm: [x, y, z],
    tcp_mm: [x, y, z],
    block_mm: [index < 6 || slipped ? -80 : 80, 0, lifted ? 60 : 15],
    half_extent_mm: [15, 15, 15],
    quat_wxyz: [1, 0, 0, 0],
    gap_mm: half * 2,
    finger_offsets_mm: [-half, half],
    touch: touching,
    contact_n: touching ? 2 : 0,
    finger_n: touching ? [1, 1] : [0, 0],
    joints_si: joints,
    command_si: [...joints],
    effort_si: joints.map(() => 0),
  }
}

function metrics(passed: boolean): ChainAttempt['metrics'] {
  const common = { sample_ms: SAMPLE_MS, samples: SAMPLES, first_touch_ms: 40, peak_bottom_mm: 45 }
  if (!passed) return { ...common, contact_samples: 2, last_touch_ms: 50, unloaded_at_ms: 60 }
  return {
    ...common, contact_samples: 4, last_touch_ms: 70, loaded_samples: 2, pickup_ms: 50,
    lifted_ms: 50, release_ms: 80, withdrawn_at_ms: 90, withdrawn_ms: (SAMPLES - 1) * SAMPLE_MS - 90,
    hold_ms: DEFAULT_CHAIN.task.hold_ms, min_carry_finger_n: 1, min_margin_mm: 30,
  }
}

function attempt(
  id: string,
  choice: ChainAttempt['choice'],
  body: ChainAssembly,
  verdict: ChainAttempt['verdict'],
  reason: string,
): ChainAttempt {
  return {
    id,
    choice,
    assembly: body,
    metrics: metrics(verdict === 'pass'),
    final_mm: [verdict === 'pass' ? 80 : -80, 0, 15],
    verdict,
    reason,
  }
}

function trace(id: string, body: ChainAssembly): ChainTrace {
  const axes = axisNames(body)
  return {
    id,
    axes,
    frames: Array.from({ length: SAMPLES }, (_, index) => frame(index, body, id === IDS.retryFirst)),
  }
}

function calibration(): NonNullable<ChainResult['calibration']> {
  return { offset_mm: [0, 0, 0], uncertainty_mm: 0.15 }
}

function probes(baseY: number, baseX = 0): NonNullable<ChainResult['probes']> {
  return [140, 128, 140].map((z) => ({
    command_mm: [baseX, baseY, z],
    observed_mm: [baseX, baseY, z],
  }))
}

export function makeChainRun(kind: ChainRunKind): ChainRun {
  switch (kind) {
    case 'pivot': {
      const body = assembly([170], 0)
      const id = IDS.pivot
      return {
        result: {
          scope: 'simulation',
          task: task(),
          attempts: [attempt(id, 'minimum_actuators', body, 'pass', 'verified')],
          selected_id: id,
          calibration: calibration(),
          probes: probes(-150),
          verdict: 'pass',
          reason: 'verified',
        },
        traces: [trace(id, body)],
      }
    }
    case 'linear': {
      const body = assembly([], 250)
      const id = IDS.linear
      return {
        result: {
          scope: 'simulation',
          task: task(),
          attempts: [attempt(id, 'minimum_actuators', body, 'pass', 'verified')],
          selected_id: id,
          calibration: calibration(),
          probes: probes(0, -120),
          verdict: 'pass',
          reason: 'verified',
        },
        traces: [trace(id, body)],
      }
    }
    case 'retry': {
      const first = assembly([170], 0)
      const second = assembly([70], 100)
      return {
        result: {
          scope: 'simulation',
          task: task(),
          attempts: [
            attempt(IDS.retryFirst, 'minimum_actuators', first, 'fail', 'slip'),
            attempt(IDS.retrySecond, 'change_chain', second, 'pass', 'verified'),
          ],
          selected_id: IDS.retrySecond,
          calibration: calibration(),
          probes: probes(-150),
          verdict: 'pass',
          reason: 'verified',
        },
        traces: [trace(IDS.retryFirst, first), trace(IDS.retrySecond, second)],
      }
    }
    case 'blind':
      return {
        result: {
          scope: 'simulation',
          task: task(),
          attempts: [],
          selected_id: null,
          verdict: 'unknown',
          reason: 'missing_observation',
        },
        traces: [],
      }
    case 'blocked':
      return {
        result: {
          scope: 'simulation',
          task: task(),
          attempts: [],
          selected_id: null,
          calibration: calibration(),
          probes: probes(-150),
          verdict: 'fail',
          reason: 'unreachable',
        },
        traces: [],
      }
    default:
      throw new Error(`unknown chain run kind: ${String(kind)}`)
  }
}
