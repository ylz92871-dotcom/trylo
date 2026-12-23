import { record } from '../body-result-call'
import type { Task } from '../types'
import { axisNames, MIN_CUT_MM, matchesRedesign, type ChainAssembly, type ChainAttempt, type ChainInput, type ChainResult } from './types'

export const SAMPLE_MS = 10
export const AXIS_ERROR_MM = 0.15
export const EDGE_ERROR_MM = 2 * AXIS_ERROR_MM
export const SUPPORT_MM = 1
export const CHAIN_PHASES = ['initial', 'approach', 'settle', 'descend', 'close', 'lift',
  'transfer', 'lower', 'release', 'retract', 'observe'] as const

type Fields = Record<string, unknown>

export function hasFields(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Fields {
  return record(value) && required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key))
}

export function vector(value: unknown, size: number): value is number[] {
  if (!Array.isArray(value) || value.length !== size) return false
  for (const part of value) if (!Number.isFinite(part)) return false
  return true
}

function range(value: unknown, low: number, high: number): value is number {
  return typeof value === 'number' && value >= low && value <= high
}

function xy(value: unknown): boolean {
  return vector(value, 2) && value.every(v => Math.abs(v) <= 1000)
}

function task(value: unknown, expected?: Task): value is Task {
  const keys = ['start_mm', 'target_mm', 'mass_g', 'size_mm', 'tray_inner_mm', 'rim_mm', 'hold_ms'] as const
  return hasFields(value, keys) && xy(value.start_mm) && xy(value.target_mm)
    && range(value.mass_g, 20, 200) && range(value.size_mm, 24, 40)
    && range(value.tray_inner_mm, 20, 400) && range(value.rim_mm, 1, 80)
    && Number.isSafeInteger(value.hold_ms) && Number(value.hold_ms) > 0
    && (!expected || keys.every(k => JSON.stringify(expected[k]) === JSON.stringify(value[k])))
}

function assembly(v: unknown, input?: ChainInput): v is ChainAssembly {
  if (!hasFields(v, ['base_mm', 'links_mm', 'stroke_mm', 'opening_mm', 'pad_friction', 'grip_force_n'])
    || !xy(v.base_mm) || !range(v.stroke_mm, 0, 600) || !range(v.opening_mm, 20, 100)
    || !range(v.pad_friction, 0.05, 2) || !range(v.grip_force_n, 0.1, 30)) return false
  const stock = input?.resources
  const cuts = v.links_mm
  if (!Array.isArray(cuts) || !vector(cuts, cuts.length) || (!cuts.length && !v.stroke_mm)
    || !cuts.every(mm => range(mm, MIN_CUT_MM, (stock?.max_link_mm ?? 600) + 1e-9))
    || cuts.reduce((sum, mm) => sum + mm, 0) > (stock?.bar_mm ?? 600) + 1e-9) return false
  return !stock || (cuts.length <= stock.hinges && (v.stroke_mm === 0 || v.stroke_mm === stock.stroke_mm)
    && JSON.stringify(v.base_mm) === JSON.stringify(stock.base_mm)
    && v.opening_mm === stock.opening_mm && v.pad_friction === stock.pad_friction
    && stock.grip_forces_n.includes(v.grip_force_n))
}

function outcome(v: Fields) {
  return typeof v.reason === 'string' && v.reason.trim().length > 0 && (v.verdict === 'pass'
    ? v.reason === 'verified' : (v.verdict === 'fail' || v.verdict === 'unknown') && v.reason !== 'verified')
}

function metrics(v: unknown, target: Task, final: number[], passed: boolean): boolean {
  if (!record(v) || v.sample_ms !== SAMPLE_MS || !Number.isSafeInteger(v.samples) || Number(v.samples) < CHAIN_PHASES.length) return false
  const duration = (Number(v.samples) - 1) * SAMPLE_MS
  for (const [name, value] of Object.entries(v)) {
    if (['xml', 'ctrl', 'traces', 'last_model', 'plan'].includes(name)) return false
    if (name === 'evidence_issue' && typeof value === 'string') continue
    if (name === 'min_carry_finger_n' && value === null && !passed) continue
    if (typeof value !== 'number' || !Number.isFinite(value)) return false
    if (name.endsWith('_ms') && (value < 0 || value > duration || value % SAMPLE_MS !== 0)) return false
    if (name.endsWith('_samples') && (!Number.isInteger(value) || value < 0 || value > Number(v.samples))) return false
  }
  if (!passed) return true
  // Even a rotated cube contains its inscribed sphere. A claimed positive
  // margin cannot exceed the room left by that sphere at the final sample.
  const half = target.size_mm / 2
  const room = target.tray_inner_mm / 2 - half - Math.max(...target.target_mm.map((x, i) => Math.abs(x - final[i]!)))
  if (Number(v.min_margin_mm) > room + AXIS_ERROR_MM || final[2]! < half - SUPPORT_MM
    || final[2]! > half * Math.sqrt(3) + SUPPORT_MM) return false
  for (const key of ['drift_mm', 'extent_drift_mm', 'support_error_mm', 'release_error_mm']) {
    if (key in v && !range(v[key], 0, SUPPORT_MM - EDGE_ERROR_MM)) return false
  }
  const { first_touch_ms, pickup_ms, lifted_ms, last_touch_ms, release_ms,
    withdrawn_at_ms, withdrawn_ms, hold_ms } = v
  return typeof first_touch_ms === 'number' && typeof pickup_ms === 'number' && typeof lifted_ms === 'number'
    && typeof last_touch_ms === 'number' && typeof release_ms === 'number'
    && typeof withdrawn_at_ms === 'number' && typeof withdrawn_ms === 'number' && typeof hold_ms === 'number'
    && first_touch_ms <= pickup_ms && pickup_ms <= lifted_ms && lifted_ms <= last_touch_ms
    && last_touch_ms + SAMPLE_MS === release_ms && release_ms <= withdrawn_at_ms
    && withdrawn_at_ms + withdrawn_ms === duration && withdrawn_ms >= hold_ms
    && hold_ms === Math.ceil(target.hold_ms / SAMPLE_MS) * SAMPLE_MS
    && Number(v.contact_samples) <= (last_touch_ms - first_touch_ms) / SAMPLE_MS + 1
    && Number(v.loaded_samples) <= Number(v.contact_samples)
    && Number(v.loaded_samples) > 0 && Number(v.min_carry_finger_n) > 0
    && Number(v.min_margin_mm) > 0 && !('unloaded_at_ms' in v || 'evidence_issue' in v)
}

function attempt(v: unknown, target: Task, input: ChainInput | undefined,
  previous: ChainAttempt | undefined): v is ChainAttempt {
  if (!hasFields(v, ['id', 'assembly', 'choice', 'metrics', 'final_mm', 'verdict', 'reason'])
    || typeof v.id !== 'string' || !/^[0-9a-f]{20}$/.test(v.id) || !outcome(v)
    || !vector(v.final_mm, 3)) return false
  const body = v.assembly
  if (!assembly(body, input) || !metrics(v.metrics, target, v.final_mm, v.verdict === 'pass')) return false
  return previous ? matchesRedesign(previous.assembly, body, v.choice) : v.choice === 'minimum_actuators'
}

function measured(v: Fields, input?: ChainInput, body?: ChainAssembly): boolean {
  if (!('probes' in v || 'calibration' in v)) return true
  if (input?.world.blind) return false
  const { calibration: c, probes } = v
  if (!hasFields(c, ['offset_mm', 'uncertainty_mm']) || !vector(c.offset_mm, 3)
    || !range(c.uncertainty_mm, 0, AXIS_ERROR_MM + 1e-9) || !Array.isArray(probes) || probes.length !== 3) return false
  const deltas: number[][] = [[], [], []]
  const base = input?.resources.base_mm ?? body?.base_mm
  const heights = new Set<number>()
  for (const p of probes) {
    if (!hasFields(p, ['command_mm', 'observed_mm']) || !vector(p.command_mm, 3) || !vector(p.observed_mm, 3)) return false
    // The unloaded fixture probes only Z. X/Y stay at the installation point,
    // with the same 0.1 mm encoder quantisation as body_chain.probe.
    const command = p.command_mm
    if (base?.some((value, i) => Math.abs(value - command[i]!) > 0.05 + 1e-9)) return false
    heights.add(p.command_mm[2]!)
    for (const [i, axis] of deltas.entries()) axis.push(p.observed_mm[i]! - p.command_mm[i]!)
  }
  // body_model.calibrate intersects the three measurement intervals. The
  // worker rounds only the midpoint to six decimals, never the uncertainty.
  let uncertainty = 0
  for (const [i, axis] of deltas.entries()) {
    const lo = Math.max(...axis) - AXIS_ERROR_MM
    const hi = Math.min(...axis) + AXIS_ERROR_MM
    const reported = c.offset_mm[i]!
    if (lo > hi + 1e-10 || Math.abs(reported - (lo + hi) / 2) > 0.000000501
      || Math.abs(reported) > 8 + AXIS_ERROR_MM
      || (input && Math.abs(input.world.offset_mm[i]! - reported) > AXIS_ERROR_MM + 1e-9)) return false
    uncertainty = Math.max(uncertainty, (hi - lo) / 2)
  }
  return heights.size >= 2 && Math.abs(uncertainty - c.uncertainty_mm) <= 1e-9
}

// Model data is untrusted and never enters the view. Bind the plan to the last
// actual execution even when the search exhausted its stock without a winner.
function model(v: unknown, last: ChainAttempt): boolean {
  if (!hasFields(v, ['xml', 'plan', 'attempt_id', 'keyframe', 'timestep_ms', 'sample_ms', 'control'])
    || v.attempt_id !== last.id || v.keyframe !== 'start' || v.timestep_ms !== 1 || v.sample_ms !== SAMPLE_MS
    || typeof v.xml !== 'string' || !v.xml.trim() || typeof v.control !== 'string' || !v.control.trim()
    || !Array.isArray(v.plan) || v.plan.length !== CHAIN_PHASES.length - 1) return false
  const count = axisNames(last.assembly).length
  let total = 0
  for (const [i, row] of v.plan.entries()) {
    if (!hasFields(row, ['phase', 'duration_ms', 'ctrl']) || row.phase !== CHAIN_PHASES[i + 1]
      || typeof row.duration_ms !== 'number' || row.duration_ms <= 0 || row.duration_ms % SAMPLE_MS !== 0
      || !vector(row.ctrl, count)) return false
    total += row.duration_ms
  }
  return total === (Number(last.metrics.samples) - 1) * SAMPLE_MS
}

function receipt(v: unknown, input?: ChainInput): v is ChainResult {
  if (!hasFields(v, ['scope', 'task', 'attempts', 'selected_id', 'verdict', 'reason'], ['probes', 'calibration', 'last_model'])
    || v.scope !== 'simulation' || !task(v.task, input?.task) || !outcome(v)
    || !Array.isArray(v.attempts)) return false
  // The worker returns before probing if the force inventory is empty.
  if (v.reason === 'missing_grip_forces_n' || input?.resources.grip_forces_n.length === 0) {
    return v.reason === 'missing_grip_forces_n' && v.verdict === 'fail' && v.selected_id === null
      && !v.attempts.length && !('calibration' in v || 'probes' in v || 'last_model' in v)
      && !input?.resources.grip_forces_n.length
  }
  if (v.reason === 'exhausted' && v.verdict !== 'fail') return false
  const seen = new Set<string>()
  let last: ChainAttempt | undefined
  for (const a of v.attempts) {
    if (!attempt(a, v.task, input, last) || seen.has(a.id) || (last && last.verdict !== 'fail')) return false
    seen.add(a.id)
    last = a
  }
  if ('last_model' in v && (!last || !model(v.last_model, last))) return false
  if (!measured(v, input, last?.assembly) || (last && !v.calibration)) return false
  if (v.verdict === 'pass') return last?.verdict === 'pass' && v.selected_id === last.id
  if (v.selected_id !== null || last?.verdict === 'pass') return false
  if (v.verdict === 'fail') return last ? last.verdict === 'fail' && v.reason === 'exhausted' : v.reason !== 'exhausted'
  // A later simulation can stop before producing a trace. Preserve earlier failures.
  return last?.verdict !== 'unknown' || last.reason === v.reason
}

export function readChainResult(raw: unknown, input?: ChainInput): ChainResult | undefined {
  if (!receipt(raw, input)) return
  const { scope, task, attempts, selected_id, verdict, reason, probes, calibration } = raw
  return { scope, task, attempts, selected_id, verdict, reason, ...(probes ? { probes, calibration } : {}) }
}
