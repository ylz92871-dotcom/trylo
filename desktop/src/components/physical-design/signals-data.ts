import type { Frame } from './types'
import type { SignalComparison } from './signals-comparison'

const channels = [
  { label: '工件中心 Z', unit: 'mm', value: (f: Frame) => f.block_mm[2] },
  { label: '夹爪中心 Z', unit: 'mm', value: (f: Frame) => f.tcp_mm[2] },
  { label: '左指接触力', unit: 'N', value: (f: Frame) => f.finger_n[0] },
  { label: '右指接触力', unit: 'N', value: (f: Frame) => f.finger_n[1] },
] as const

export function fraction(frames: readonly Frame[], index: number) {
  const start = frames[0]!.t_ms
  const span = frames[frames.length - 1]!.t_ms - start
  return span > 0 ? (frames[index]!.t_ms - start) / span : 0
}

// Snap to a recording, never a synthetic intermediate sample.
export function nearestFrame(frames: readonly Frame[], ratio: number) {
  let lo = 0
  let hi = frames.length - 1
  if (hi <= 0 || ratio <= 0) return 0
  if (ratio >= 1) return hi
  const start = frames[0]!.t_ms
  const time = start + ratio * (frames[hi]!.t_ms - start)
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2)
    if (frames[mid]!.t_ms < time) lo = mid
    else hi = mid
  }
  return time - frames[lo]!.t_ms <= frames[hi]!.t_ms - time ? lo : hi
}

function upper(value: number) {
  if (value <= 0) return 1
  const step = 10 ** Math.floor(Math.log10(value)) / 2
  return Number((Math.ceil(value / step) * step).toPrecision(4))
}

type Samples = readonly (Frame | undefined)[]
type Reading = (frame: Frame) => number

function limits(frames: Samples, value: Reading) {
  let min = 0
  let peak = -Infinity
  let peakIndex = 0
  let peakCount = 0
  for (const [index, frame] of frames.entries()) {
    if (!frame) continue
    const sample = value(frame)
    min = Math.min(min, Math.floor(sample))
    // Compare unrounded samples and keep the first occurrence of a plateau.
    if (sample > peak) {
      peak = sample
      peakIndex = index
      peakCount = 1
    } else if (sample === peak) {
      peakCount++
    }
  }
  return { min, peak, peakIndex, peakCount }
}

// The recorder supplies one frame every 10 ms. End both strokes and fills at
// missing observations, including gaps present in both attempts.
const samplePeriodMs = 10

function paths(samples: Samples, times: string[], y: Reading, fill: boolean) {
  let path = ''
  let area = ''
  let points = ''
  let start = 0
  let segment = ''
  for (const [i, frame] of samples.entries()) {
    if (!frame) continue
    if (!segment) start = i
    segment += `${segment ? 'L' : 'M'}${times[i]} ${y(frame).toFixed(3)}`
    const next = samples[i + 1]
    if (next && next.t_ms > frame.t_ms && next.t_ms - frame.t_ms <= samplePeriodMs) continue
    path += segment
    if (start === i) points += `${segment}h0`
    else if (fill) area += `${segment}V100H${times[start]}Z`
    segment = ''
  }
  return { path, area, points }
}

function previousTrace(comparison: SignalComparison, value: Reading, times: string[], y: Reading) {
  const { source, samples } = comparison
  const { peak, peakIndex, peakCount } = limits(source, value)
  // A cropped view must never turn a smaller local maximum into the trial peak.
  const target = samples.findIndex(sample => sample !== undefined && value(sample) === peak)
  return {
    ...paths(samples, times, y, false),
    target,
    sample: samples[target] ?? source[peakIndex]!,
    peakCount,
    total: source.length,
  }
}

export function signalTraces(frames: readonly Frame[], comparison?: SignalComparison) {
  let force = 0
  for (const frame of frames) force = Math.max(force, ...frame.finger_n)
  for (const frame of comparison?.samples ?? []) {
    if (frame) force = Math.max(force, ...frame.finger_n)
  }
  const times = frames.map((_, i) => (fraction(frames, i) * 1000).toFixed(3))

  return channels.map(({ label, unit, value }) => {
    const current = limits(frames, value)
    const previous = comparison ? limits(comparison.samples, value) : current
    const min = Math.min(current.min, previous.min)
    const max = upper(unit === 'N' ? force : Math.max(current.peak, previous.peak))
    const y = (frame: Frame) => (max - value(frame)) * 100 / (max - min)
    const digits = unit === 'N' ? 3 : 1
    const reading = (frame: Frame) => `${value(frame).toFixed(digits)} ${unit}`
    const delta = (frame: Frame, other: Frame) => {
      const difference = value(frame) - value(other)
      const magnitude = Math.abs(difference).toFixed(digits)
      const sign = Number(magnitude) === 0 ? '' : difference > 0 ? '+' : '−'
      return `${sign}${magnitude} ${unit}`
    }
    return {
      label, min, max, y, reading, delta,
      peakIndex: current.peakIndex, peakCount: current.peakCount,
      ...paths(frames, times, y, true),
      previous: comparison && previousTrace(comparison, value, times, y),
    }
  })
}
