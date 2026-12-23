// What changed between two adjacent attempts of one synthesized chain. Every
// line is read from the attempts' own fields: the module never repeats a choice
// label as a cause, and it never samples a phase the earlier trial lacks.
import { matchesRedesign, sameChain, type ChainAttempt, type ChainFrame, type ChainTrace } from './types'
import { measure, outcome } from '../report-format'
import { attemptWording } from './diagnostics'

export interface ChainChanges {
  structure: string[]
  control: string[]
  outcome: string[]
}

function plain(value: number): string {
  return measure(value, '') ?? String(value)
}

function sameValues(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

// The search labels only two of the four choices from fields it changed.
// minimum_actuators and next_untried carry no field contract here; the result
// reader already rejects a baseline label outside the first attempt.
export function choiceMatches(previous: ChainAttempt, next: ChainAttempt): boolean {
  return next.choice === 'minimum_actuators' || matchesRedesign(previous.assembly, next.assembly, next.choice)
}

function structureLines(previous: ChainAttempt, next: ChainAttempt): string[] {
  const before = previous.assembly
  const after = next.assembly
  const lines: string[] = []

  if (before.links_mm.length !== after.links_mm.length) {
    lines.push(`杆数 ${before.links_mm.length} → ${after.links_mm.length}`)
  }
  const links = Math.max(before.links_mm.length, after.links_mm.length)
  for (let index = 0; index < links; index++) {
    const from = before.links_mm[index]
    const to = after.links_mm[index]
    if (from === to) continue
    if (from === undefined && to !== undefined)
      lines.push(`第 ${index + 1} 杆 无 → ${plain(to)} mm`)
    else if (to === undefined && from !== undefined)
      lines.push(`第 ${index + 1} 杆 ${plain(from)} mm → 无`)
    else if (from !== undefined && to !== undefined)
      lines.push(`第 ${index + 1} 杆 ${plain(from)} → ${plain(to)} mm`)
  }

  const stroke = (value: number) => (value ? `${plain(value)} mm` : '无')
  if (before.stroke_mm !== after.stroke_mm) {
    lines.push(`行程 ${stroke(before.stroke_mm)} → ${stroke(after.stroke_mm)}`)
  }
  if (!sameValues(before.base_mm, after.base_mm)) {
    lines.push(
      `底座 [${before.base_mm.map(plain).join(', ')}] → [${after.base_mm.map(plain).join(', ')}] mm`,
    )
  }
  if (before.opening_mm !== after.opening_mm) {
    lines.push(`开口 ${plain(before.opening_mm)} → ${plain(after.opening_mm)} mm`)
  }
  if (before.pad_friction !== after.pad_friction) {
    lines.push(`垫摩擦 ${plain(before.pad_friction)} → ${plain(after.pad_friction)}`)
  }

  if (!lines.length) lines.push('结构未变')
  if (!choiceMatches(previous, next) && next.choice === 'change_chain') {
    lines.push('选型依据与实际字段不符（change_chain）：杆与行程都没有变')
  }
  return lines
}

function controlLines(previous: ChainAttempt, next: ChainAttempt): string[] {
  const before = previous.assembly.grip_force_n
  const after = next.assembly.grip_force_n
  const lines = [
    before === after
      ? `每指夹持力 ${plain(before)} N 不变`
      : `每指夹持力 ${plain(before)} → ${plain(after)} N`,
  ]

  if (!choiceMatches(previous, next) && next.choice === 'increase_grip') {
    const reasons: string[] = []
    if (!sameChain(previous.assembly, next.assembly)) reasons.push('杆或行程也变了')
    if (!(after > before)) reasons.push('每指夹持力没有增加')
    lines.push(`选型依据与实际字段不符（increase_grip）：${reasons.join('，')}`)
  }
  return lines
}

function resultText(attempt: ChainAttempt): string {
  if (attempt.verdict === 'pass') return '通过'
  const label = attempt.reason === 'slip' ? attemptWording(attempt).title : outcome(attempt)
  if (attempt.verdict === 'unknown') return label === '无法判定' ? '未知' : `未知（${label}）`
  return label === '未通过' ? '未通过' : `未通过（${label}）`
}

function outcomeLines(previous: ChainAttempt, next: ChainAttempt): string[] {
  const before = resultText(previous)
  const after = resultText(next)
  const lines = [before === after ? `仍${after}` : `${before} → ${after}`]

  const samples = [previous.metrics.samples, next.metrics.samples]
  if (
    typeof samples[0] === 'number' &&
    typeof samples[1] === 'number' &&
    samples[0] !== samples[1]
  ) {
    lines.push(`采样 ${plain(samples[0])} → ${plain(samples[1])} 帧`)
  }

  const from = previous.final_mm.map(plain)
  const to = next.final_mm.map(plain)
  if (from.join() !== to.join()) {
    lines.push(`终点 [${from.join(', ')}] → [${to.join(', ')}] mm`)
  }
  return lines
}

export function chainChanges(previous: ChainAttempt, next: ChainAttempt): ChainChanges {
  return {
    structure: structureLines(previous, next),
    control: controlLines(previous, next),
    outcome: outcomeLines(previous, next),
  }
}

interface PhaseRun {
  phase: string
  first: number
  last: number
}

function phaseRuns(frames: readonly ChainFrame[]): PhaseRun[] {
  const runs: PhaseRun[] = []
  for (const [index, frame] of frames.entries()) {
    const run = runs[runs.length - 1]
    if (run && run.phase === frame.phase) run.last = index
    else runs.push({ phase: frame.phase, first: index, last: index })
  }
  return runs
}

function runAt(runs: readonly PhaseRun[], index: number): number {
  return runs.findIndex((run) => index >= run.first && index <= run.last)
}

function occurrence(runs: readonly PhaseRun[], run: number): number {
  const phase = runs[run]?.phase
  let seen = 0
  for (let index = 0; index < run; index++) if (runs[index]?.phase === phase) seen++
  return seen
}

// Relative progress spans 0..1 inside one phase run, so different sample counts
// still agree on both ends. A phase the other trial lacks returns null instead
// of borrowing a neighbour; repeated phases match by their ordinal.
export function peerFrame(a: ChainTrace, b: ChainTrace, index: number): number | null {
  if (!Number.isInteger(index) || index < 0 || index >= a.frames.length) return null

  const runsA = phaseRuns(a.frames)
  const runA = runAt(runsA, index)
  const run = runsA[runA]
  if (!run) return null

  const peers = phaseRuns(b.frames).filter((candidate) => candidate.phase === run.phase)
  const peer = peers[occurrence(runsA, runA)]
  if (!peer) return null

  // Compare integer remainders so every exact half-step selects the earlier sample.
  const span = run.last - run.first
  if (!span) return peer.first
  const numerator = (index - run.first) * (peer.last - peer.first)
  return peer.first + Math.floor(numerator / span) + (2 * (numerator % span) > span ? 1 : 0)
}
