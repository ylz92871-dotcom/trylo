// Per-axis chart data for one synthesized chain trace. Commands, measured
// joints and actuator efforts share the actuator order, so one name selects
// the same column in all three; nothing here compares positions across axes.
import type { ChainFrame, ChainTrace } from './types'

export interface ChainSignalRow {
  ms: number
  command: number
  actual: number
  effort: number
}

export interface ChainSignal {
  positionUnit: 'mm' | 'rad'
  effortUnit: 'N' | 'N·m'
  rows: ChainSignalRow[]
  peakError: number
  peakMs: number
}

// body_chain.py drives every cut link and the wrist as a hinge. The jaws are
// separate slides, not one grip width, and the wrist is not a jaw.
function rotary(axis: string): boolean {
  return axis === 'wrist' || /^turn_\d+$/.test(axis)
}

function linear(axis: string): boolean {
  return axis === 'reach' || axis === 'z' || axis === 'left' || axis === 'right'
}

function readings(frame: ChainFrame, width: number, column: number): [number, number, number] | undefined {
  const { joints_si: actual, command_si: command, effort_si: effort } = frame
  if (!Array.isArray(actual) || actual.length !== width) return
  if (!Array.isArray(command) || command.length !== width) return
  if (!Array.isArray(effort) || effort.length !== width) return
  // A missing or non-finite sample would silently rescale the whole curve.
  for (let i = 0; i < width; i++) {
    if (!Number.isFinite(actual[i]) || !Number.isFinite(command[i]) || !Number.isFinite(effort[i])) return
  }
  return [actual[column]!, command[column]!, effort[column]!]
}

export function chainSignal(trace: ChainTrace, axis: string): ChainSignal | undefined {
  const { axes, frames } = trace
  const column = axes.indexOf(axis)
  // Pair by name: a run may omit reach or the wrist, and duplicate names leave
  // no single column to attribute. Either case would plot another axis' data.
  if (column < 0 || axes.lastIndexOf(axis) !== column) return
  const isRotary = rotary(axis)
  if (!isRotary && !linear(axis)) return
  if (!frames.length) return

  // Joint positions are recorded in metres and charted in millimetres. Rotary
  // joints already arrive in radians; effort needs no conversion (N or N·m).
  const scale = isRotary ? 1 : 1000
  const rows: ChainSignalRow[] = []
  let peakError = -1
  let peakMs = 0
  for (const frame of frames) {
    const values = readings(frame, axes.length, column)
    if (!values || !Number.isFinite(frame.t_ms)) return
    const [joint, target, force] = values
    const actual = joint * scale
    const command = target * scale
    const error = Math.abs(actual - command)
    if (!Number.isFinite(error)) return
    // Keep the first sample of a plateau so a chart marker cannot drift.
    if (error > peakError) {
      peakError = error
      peakMs = frame.t_ms
    }
    // Effort stays signed: a jaw loaded against the block is negative, and
    // plotting |F| would hide which way the actuator is pushing.
    rows.push({ ms: frame.t_ms, command, actual, effort: force })
  }
  return {
    positionUnit: isRotary ? 'rad' : 'mm',
    effortUnit: isRotary ? 'N·m' : 'N',
    rows,
    peakError,
    peakMs,
  }
}
