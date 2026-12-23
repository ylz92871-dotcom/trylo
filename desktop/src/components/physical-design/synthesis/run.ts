import { record } from '../body-result-call'
import type { Vec3 } from '../types'
import { AXIS_ERROR_MM, CHAIN_PHASES, EDGE_ERROR_MM, SAMPLE_MS, SUPPORT_MM, hasFields, readChainResult, vector } from './result'
import { axisNames, type ChainAssembly, type ChainAttempt, type ChainFrame, type ChainInput,
  type ChainRun, type ChainTrace } from './types'

const FIELDS = ['t_ms', 'phase', 'valid', 'encoder_mm', 'tcp_mm', 'block_mm', 'half_extent_mm',
  'quat_wxyz', 'gap_mm', 'finger_offsets_mm', 'finger_n', 'touch', 'contact_n',
  'joints_si', 'command_si', 'effort_si']
// body_observation rounds positions to 0.1 mm. The private capture retains
// full precision, including the positions of the two independent fingers.
const OBSERVATION_ROUNDING_MM = 0.05 + 1e-9
const close = (a: number, b: number) => Math.abs(a - b) <= 1e-6

function frame(v: unknown, index: number, axes: number): v is ChainFrame {
  return hasFields(v, FIELDS) && v.valid === true && v.t_ms === index * SAMPLE_MS && typeof v.phase === 'string'
    && vector(v.encoder_mm, 3) && vector(v.tcp_mm, 3) && vector(v.block_mm, 3) && vector(v.half_extent_mm, 3)
    && v.half_extent_mm.every(x => x > 0) && vector(v.quat_wxyz, 4) && close(Math.hypot(...v.quat_wxyz), 1)
    && vector(v.finger_offsets_mm, 2) && Number.isFinite(v.gap_mm)
    && vector(v.finger_n, 2) && v.finger_n.every(x => x >= 0)
    && typeof v.touch === 'boolean' && typeof v.contact_n === 'number' && Number.isFinite(v.contact_n)
    && close(v.contact_n, v.finger_n[0]! + v.finger_n[1]!) && (v.touch || v.contact_n === 0)
    && vector(v.joints_si, axes) && vector(v.command_si, axes) && vector(v.effort_si, axes)
}

// Cross-check the measured joint vector against the independently recorded
// encoder and tool site. Using the command vector here would hide servo lag.
function pose(body: ChainAssembly, f: ChainFrame, offset: Vec3) {
  let [x, y] = body.base_mm
  const q = f.joints_si
  let yaw = 0
  let i = 0
  for (const length of body.links_mm) {
    yaw += q[i++]!
    x += length * Math.cos(yaw)
    y += length * Math.sin(yaw)
  }
  if (body.stroke_mm) {
    const reach = 1000 * q[i++]!
    x += reach * Math.cos(yaw)
    y += reach * Math.sin(yaw)
  }
  if (body.links_mm.length) yaw += q[i++]!
  const z = q[i++]! * 1000
  const left = -q[i++]! * 1000
  const right = q[i]! * 1000
  const [dx, dy, dz] = offset
  const [ex, ey, ez] = f.encoder_mm
  const [tx, ty, tz] = f.tcp_mm
  return close(x, ex) && close(y, ey) && close(z, ez)
    && close(tx, x + dx * Math.cos(yaw) - dy * Math.sin(yaw))
    && close(ty, y + dx * Math.sin(yaw) + dy * Math.cos(yaw)) && close(tz, z + dz)
    && close(left, f.finger_offsets_mm[0]) && close(right, f.finger_offsets_mm[1])
    && close(f.gap_mm, right - left)
}

// MuJoCo projects the cube's three local half axes onto each world axis.
// A substituted quaternion must not let the drawing disagree with the bounds.
function cube(f: ChainFrame, half: number) {
  const [w, x, y, z] = f.quat_wxyz
  const axis = (a: number, b: number, c: number) => half * (
    Math.abs(1 - 2 * (b * b + c * c)) + 2 * (Math.abs(a * b - w * c) + Math.abs(a * c + w * b)))
  const [hx, hy, hz] = f.half_extent_mm
  return close(hx, axis(x, y, z)) && close(hy, axis(y, z, x)) && close(hz, axis(z, x, y))
}

// Match observe() on the same binary float. toFixed rounds exact ties away
// from zero, whereas Python round uses the even neighbour.
function observed(value: number, digits: 1 | 3 = 1) {
  const scaled = value * 10 ** digits
  const exactTie = Number.isInteger(value * 2 ** (digits + 1)) && !Number.isInteger(scaled)
  if (exactTie && Math.trunc(scaled) % 2 === 0) return Math.trunc(scaled) / 10 ** digits
  return Number(value.toFixed(digits))
}

// Check only claims made by the worker. A geometry error can stop it before
// the load test, and a slip need not have an unloaded_at_ms observation.
function loadEvidence(a: ChainAttempt, frames: ChainFrame[], rim: number) {
  const m = a.metrics
  let pickup: number | undefined
  let lifted: number | undefined
  let unload: number | undefined
  let loaded = 0
  let minimum = Infinity
  for (const f of frames) {
    const bottom = observed(f.block_mm[2]) - observed(f.half_extent_mm[2])
    if (bottom <= SUPPORT_MM + EDGE_ERROR_MM) continue
    const force = observed(Math.min(...f.finger_n), 3)
    if (force === 0) {
      unload ??= f.t_ms
      continue
    }
    pickup ??= f.t_ms
    if (bottom > rim + EDGE_ERROR_MM) lifted ??= f.t_ms
    loaded++
    minimum = Math.min(minimum, force)
  }
  if (m.unloaded_at_ms !== undefined && (a.reason !== 'slip' || m.unloaded_at_ms !== unload)) return false
  if (m.pickup_ms !== undefined && m.pickup_ms !== pickup) return false
  if (m.lifted_ms !== undefined && m.lifted_ms !== lifted) return false
  if (m.loaded_samples !== undefined && (unload !== undefined || m.loaded_samples !== loaded)) return false
  return m.min_carry_finger_n === undefined || m.min_carry_finger_n === (loaded ? minimum : null)
}

function withdrawn(f: ChainFrame) {
  const top = observed(f.block_mm[2]) + observed(f.half_extent_mm[2])
  return !f.touch && observed(f.tcp_mm[2]) - 10 > top + 3 * AXIS_ERROR_MM
}

// Only the worker judges success. The reader cannot promote a failure by
// looking at its last frame.
function witnessed(a: ChainAttempt, frames: ChainFrame[], input: ChainInput, first: number, last: number) {
  const m = a.metrics
  if (m.first_touch_ms !== undefined && m.first_touch_ms !== first * SAMPLE_MS) return false
  if (m.last_touch_ms !== undefined && m.last_touch_ms !== last * SAMPLE_MS) return false
  if (!loadEvidence(a, frames, input.task.rim_mm)) return false
  if (m.release_ms !== undefined && (last < 0 || m.release_ms !== (last + 1) * SAMPLE_MS)) return false
  if (m.withdrawn_at_ms !== undefined) {
    let start = frames.length
    while (start > last + 1 && withdrawn(frames[start - 1]!)) start--
    if (frames[start]?.t_ms !== m.withdrawn_at_ms) return false
  }
  if (a.verdict !== 'pass') return true
  const pickup = Number(m.pickup_ms) / SAMPLE_MS
  const lifted = Number(m.lifted_ms) / SAMPLE_MS
  if (first < 0 || first > pickup || last < lifted || (last + 1) * SAMPLE_MS !== m.release_ms) return false
  const high = frames[lifted]
  if (!high || !high.touch || high.block_mm[2] - high.half_extent_mm[2] <= input.task.rim_mm) return false
  for (let i = lifted; i <= last; i++) if (!frames[i]?.touch) return false

  const { target_mm: [tx, ty], tray_inner_mm } = input.task
  const start = frames.length - 1 - Number(m.hold_ms) / SAMPLE_MS
  for (let i = start; i < frames.length; i++) {
    const f = frames[i]
    if (!f || f.touch) return false
    const [x, y, z] = f.block_mm
    const [hx, hy, hz] = f.half_extent_mm
    if (Math.abs(x - tx) + hx > tray_inner_mm / 2 || Math.abs(y - ty) + hy > tray_inner_mm / 2
      || Math.abs(z - hz) > 1) return false
    // Both the last position and the reported span came from rounded samples.
    const drift = typeof m.drift_mm === 'number' ? m.drift_mm : SUPPORT_MM - EDGE_ERROR_MM
    if (f.block_mm.some((p, j) => Math.abs(p - a.final_mm[j]!) > drift + OBSERVATION_ROUNDING_MM)) return false
  }
  return true
}

function recording(raw: unknown, a: ChainAttempt, input: ChainInput): raw is ChainTrace {
  if (!hasFields(raw, ['id', 'axes', 'frames']) || raw.id !== a.id) return false
  const { frames, axes } = raw
  const expected = axisNames(a.assembly)
  if (!Array.isArray(axes) || axes.length !== expected.length || !expected.every((name, i) => axes[i] === name)
    || !Array.isArray(frames) || frames.length !== a.metrics.samples) return false
  let phase = 0
  let first = -1
  let last = -1
  let contacts = 0
  for (const [i, f] of frames.entries()) {
    if (!frame(f, i, axes.length) || !pose(a.assembly, f, input.world.offset_mm)
      || !cube(f, input.task.size_mm / 2)) return false
    if (i > 0 && f.phase === CHAIN_PHASES[phase + 1]) phase++
    if (f.phase !== CHAIN_PHASES[phase] || (i > 0 && phase === 0)) return false
    if (f.touch) {
      if (!contacts) first = i
      last = i
      contacts++
    }
  }
  if (phase !== CHAIN_PHASES.length - 1 || contacts !== a.metrics.contact_samples) return false
  const initial: ChainFrame = frames[0]
  const final: ChainFrame = frames[frames.length - 1]
  const origin = [...input.task.start_mm, input.task.size_mm / 2]
  return initial.block_mm.every((p, i) => close(p, origin[i]!))
    && final.block_mm.every((p, i) => Math.abs(p - a.final_mm[i]!) <= OBSERVATION_ROUNDING_MM)
    && witnessed(a, frames, input, first, last)
}

export function readChainRun(raw: unknown, input: ChainInput): ChainRun | undefined {
  if (!hasFields(raw, ['result', 'traces']) || !record(raw.result) || 'last_model' in raw.result) return
  const result = readChainResult(raw.result, input)
  if (!result || !Array.isArray(raw.traces) || raw.traces.length !== result.attempts.length) return
  const traces: ChainTrace[] = []
  for (const [i, attempt] of result.attempts.entries()) {
    const trace: unknown = raw.traces[i]
    if (!recording(trace, attempt, input)) return
    traces.push(trace)
  }
  return { result, traces }
}
