import type { ToolMessage } from '../chat/types'
import { bodyCall, record } from './body-result-call'
import { DEFAULT_EXPERIMENT, type Experiment, type Task, type AttemptSummary, type EpisodeResult, type SeriesResult } from './types'

function inRange(n: unknown, low: number, high: number): n is number {
  return typeof n === 'number' && n >= low && n <= high
}

function point(value: unknown, radius: number, length: number) {
  return (
    Array.isArray(value) &&
    value.length === length &&
    Array.from(value).every((n) => inRange(n, -radius, radius))
  )
}

function columns(value: unknown, defaults: object): value is Record<string, unknown> {
  return record(value) && Object.keys(value).every((key) => Object.hasOwn(defaults, key))
}

// Round-trip only experiments the form can express. The worker allows
// custom parts, while the checkboxes represent the standard inventory.
function subset<T>(values: unknown, standard: T[]): values is T[] {
  return Array.isArray(values) && Array.from(values).every((value) => standard.includes(value))
}

function sameTask(task: Task, result: Task) {
  return (
    task.start_mm.every((n, i) => result.start_mm[i] === n) &&
    task.target_mm.every((n, i) => result.target_mm[i] === n) &&
    task.size_mm === result.size_mm &&
    task.mass_g === result.mass_g &&
    task.tray_inner_mm === result.tray_inner_mm &&
    task.rim_mm === result.rim_mm &&
    task.hold_ms === result.hold_ms
  )
}

function originalTask(task: unknown): Task | undefined {
  if (!columns(task, DEFAULT_EXPERIMENT.task)) return
  if (
    !Object.hasOwn(task, 'start_mm') ||
    !Object.hasOwn(task, 'target_mm') ||
    !point(task.start_mm, 1000, 2) ||
    !point(task.target_mm, 1000, 2)
  )
    return
  const t = { ...DEFAULT_EXPERIMENT.task, ...task }
  if (
    !inRange(t.size_mm, 24, 40) ||
    !inRange(t.mass_g, 20, 200) ||
    !inRange(t.tray_inner_mm, 20, 400) ||
    !inRange(t.rim_mm, 1, 80) ||
    !Number.isSafeInteger(t.hold_ms) ||
    t.hold_ms < 1
  )
    return

  return t
}

/** The result can disqualify a request, but never supply its missing arguments. */
export function originalExperiment(message: ToolMessage, observed: Task): Experiment | undefined {
  const call = bodyCall(message.tool, message.input)
  if (call?.kind !== 'single' || !record(call.input)) return
  const input = call.input
  if (Object.keys(input).some((k) => !['task', 'stock', 'world', 'output', 'verify', 'optimize'].includes(k))) return
  if ('optimize' in input && typeof input.optimize !== 'boolean') return
  if ('verify' in input && typeof input.verify !== 'boolean') return
  if ('output' in input && input.output !== 'summary' && input.output !== 'model') return
  const base = DEFAULT_EXPERIMENT
  const { stock = {}, world = {} } = input
  const t = originalTask(input.task)
  if (!t || !sameTask(t, observed) || !columns(stock, base.stock) || !columns(world, base.world)) return

  const w = { ...base.world, ...world }
  if (
    !point(w.offset_mm, 8, 3) ||
    !inRange(w.friction_scale, 0.01, 2) ||
    typeof w.blind !== 'boolean' ||
    typeof w.reverse_x !== 'boolean' ||
    typeof w.reverse_y !== 'boolean'
  )
    return

  const s = { ...base.stock, ...stock }
  if (
    !subset(s.axes, base.stock.axes) ||
    !subset(s.spans_mm, base.stock.spans_mm) ||
    !subset(s.openings_mm, base.stock.openings_mm) ||
    !subset(s.grip_forces_n, base.stock.grip_forces_n) ||
    !subset(s.pad_frictions, base.stock.pad_frictions)
  )
    return

  return {
    task: { ...t, start_mm: [...t.start_mm], target_mm: [...t.target_mm] },
    world: { ...w, offset_mm: [...w.offset_mm] },
    stock: {
      axes: [...new Set(s.axes)],
      spans_mm: [...new Set(s.spans_mm)],
      openings_mm: [...new Set(s.openings_mm)],
      grip_forces_n: [...new Set(s.grip_forces_n)],
      pad_frictions: [...new Set(s.pad_frictions)],
    },
  }
}

export interface AssemblyRow {
  episode: number
  task: Task
  attempt: AttemptSummary
  revoked: boolean
}

// Summary-only tools have no replay samples. Keep a read-only view of their
// actual choices, including custom inventories and withdrawn evidence.
export function assemblyRows(message: ToolMessage, result: SeriesResult | EpisodeResult): AssemblyRow[] {
  const call = bodyCall(message.tool, message.input)
  if (!record(call?.input)) return []
  if (!('episodes' in result)) {
    const task = originalTask(call.input.task)
    if (!task || !sameTask(task, result.task)) return []
    return result.attempts.map(attempt => ({ task, episode: 1, attempt, revoked: false }))
  }
  const inputs = call.input.episodes
  if (!Array.isArray(inputs) || inputs.length !== result.episodes.length) return []
  const revoked = new Set(result.learning.revoked_ids)
  const rows: AssemblyRow[] = []
  for (const { episode, attempts } of result.episodes) {
    const input: unknown = inputs[episode - 1]
    const task = record(input) && originalTask(input.task)
    if (!task) return []
    for (const attempt of attempts) rows.push({ episode, task, attempt, revoked: revoked.has(attempt.id) })
  }
  return rows
}
