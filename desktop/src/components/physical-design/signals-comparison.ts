import type { Frame } from './types'

export interface SignalComparison {
  source: readonly Frame[]
  samples: readonly (Frame | undefined)[]
  matched: number
}

export function alignSignals(current: readonly Frame[], previous?: readonly Frame[]): SignalComparison | undefined {
  if (!previous?.length || !current.length || previous === current) return undefined

  // Duplicate timestamps are ambiguous. Never borrow a neighbour, even across
  // a short gap or when only one of the two clocks has a sample there.
  const byTime = new Map<number, Frame | undefined>()
  const source: Frame[] = []
  for (const sample of previous) {
    const t = sample.t_ms
    if (!Number.isFinite(t)) continue
    const valid = Number.isFinite(sample.block_mm[2]) && Number.isFinite(sample.tcp_mm[2])
      && Number.isFinite(sample.finger_n[0]) && Number.isFinite(sample.finger_n[1])
    if (valid) source.push(sample)
    byTime.set(t, byTime.has(t) || !valid ? undefined : sample)
  }

  let matched = 0
  const samples = current.map(({ t_ms }, i) => {
    if (current[i - 1]?.t_ms === t_ms || current[i + 1]?.t_ms === t_ms) return undefined
    const sample = byTime.get(t_ms)
    if (sample) matched++
    return sample
  })
  return matched ? { source, samples, matched } : undefined
}
