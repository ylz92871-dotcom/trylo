// The only parser for one synthesis request. Defaults and ranges mirror
// body_inputs.TASK and body_topology.DEFAULT, so the manual form, the chat
// call and the desktop client cannot grow separate validation.
import { record } from '../body-result-call'
import type { Task, Vec2, Vec3 } from '../types'
import { DEFAULT_CHAIN, MIN_CUT_MM, type ChainInput, type ResourceSet } from './types'

export type ChainInputSource = 'manual' | 'chat'

export type ChainInputRead =
  | { ok: true, value: ChainInput }
  | { ok: false, field: string, reason: string }

type Read<T> = { ok: true, value: T } | { ok: false, field: string, reason: string }

// Inclusive worker domains. The worker remains the last authority; these
// bounds let the form and the parser reject impossible requests before a run.
export const CHAIN_INPUT_LIMITS = {
  task: {
    start_mm: [-1000, 1000],
    target_mm: [-1000, 1000],
    size_mm: [24, 40],
    mass_g: [20, 200],
    tray_inner_mm: [20, 400],
    rim_mm: [1, 80],
  },
  resources: {
    base_mm: [-1000, 1000],
    bar_mm: [0, 600],
    max_link_mm: [MIN_CUT_MM, 600],
    stroke_mm: [0, 600],
    opening_mm: [20, 100],
    pad_friction: [0.05, 2],
    grip_force_n: [0.1, 30],
  },
  world: {
    offset_mm: [-8, 8],
    friction_scale: [0.01, 2],
  },
} as const

const TASK_KEYS = ['start_mm', 'target_mm', 'size_mm', 'mass_g', 'tray_inner_mm', 'rim_mm', 'hold_ms']
const RESOURCE_KEYS = ['base_mm', 'bar_mm', 'max_link_mm', 'hinges', 'stroke_mm', 'opening_mm',
  'pad_friction', 'grip_forces_n']
const WORLD_KEYS = ['offset_mm', 'friction_scale', 'blind']
const REVERSE_KEYS = ['reverse_x', 'reverse_y']
const OUTPUT_VALUES = ['summary', 'model']

function fail(field: string, reason: string): Read<never> {
  return { ok: false, field, reason }
}

function numberField(value: unknown, field: string, range: readonly [number, number]): Read<number> {
  if (value === null) return fail(field, 'null_value')
  if (typeof value !== 'number') return fail(field, 'invalid_type')
  if (!Number.isFinite(value)) return fail(field, 'not_finite')
  const [low, high] = range
  if (value < low || value > high) return fail(field, 'out_of_range')
  return { ok: true, value }
}

// Hinges and hold_ms are whole counts. 3.0 is the same JSON number as 3, but
// 2.5 must never select a fractional actuator index.
function integerField(value: unknown, field: string, minimum: number): Read<number> {
  if (value === null) return fail(field, 'null_value')
  if (typeof value !== 'number') return fail(field, 'invalid_type')
  if (!Number.isFinite(value)) return fail(field, 'not_finite')
  if (!Number.isInteger(value)) return fail(field, 'not_integer')
  if (!Number.isSafeInteger(value) || value < minimum) return fail(field, 'out_of_range')
  return { ok: true, value }
}

function vectorField(value: unknown, field: string, size: number,
  range: readonly [number, number]): Read<number[]> {
  if (value === null) return fail(field, 'null_value')
  if (!Array.isArray(value)) return fail(field, 'invalid_type')
  if (value.length !== size) return fail(field, 'invalid_length')
  const parts: number[] = []
  for (const [index, item] of value.entries()) {
    const read = numberField(item, `${field}[${index}]`, range)
    if (!read.ok) return read
    parts.push(read.value)
  }
  return { ok: true, value: parts }
}

function pairField(value: unknown, field: string, range: readonly [number, number]): Read<Vec2> {
  const read = vectorField(value, field, 2, range)
  if (!read.ok) return read
  const [x, y] = read.value
  return { ok: true, value: [x!, y!] }
}

function tripleField(value: unknown, field: string, range: readonly [number, number]): Read<Vec3> {
  const read = vectorField(value, field, 3, range)
  if (!read.ok) return read
  const [x, y, z] = read.value
  return { ok: true, value: [x!, y!, z!] }
}

function forceList(value: unknown): Read<number[]> {
  if (value === null) return fail('resources.grip_forces_n', 'null_value')
  if (!Array.isArray(value)) return fail('resources.grip_forces_n', 'invalid_type')
  const forces: number[] = []
  for (const [index, item] of value.entries()) {
    const read = numberField(item, `resources.grip_forces_n[${index}]`,
      CHAIN_INPUT_LIMITS.resources.grip_force_n)
    if (!read.ok) return read
    forces.push(read.value)
  }
  return { ok: true, value: forces }
}

function readTask(value: unknown): Read<Task> {
  if (value === null) return fail('task', 'null_value')
  if (!record(value)) return fail('task', 'invalid_type')
  const extra = Object.keys(value).find(key => !TASK_KEYS.includes(key))
  if (extra !== undefined) return fail(`task.${extra}`, 'unknown_field')
  for (const key of ['start_mm', 'target_mm']) {
    if (!Object.hasOwn(value, key)) return fail(`task.${key}`, 'missing_field')
  }

  const start = pairField(value.start_mm, 'task.start_mm', CHAIN_INPUT_LIMITS.task.start_mm)
  if (!start.ok) return start
  const target = pairField(value.target_mm, 'task.target_mm', CHAIN_INPUT_LIMITS.task.target_mm)
  if (!target.ok) return target

  const task: Task = { ...DEFAULT_CHAIN.task, start_mm: start.value, target_mm: target.value }
  if (Object.hasOwn(value, 'size_mm')) {
    const read = numberField(value.size_mm, 'task.size_mm', CHAIN_INPUT_LIMITS.task.size_mm)
    if (!read.ok) return read
    task.size_mm = read.value
  }
  if (Object.hasOwn(value, 'mass_g')) {
    const read = numberField(value.mass_g, 'task.mass_g', CHAIN_INPUT_LIMITS.task.mass_g)
    if (!read.ok) return read
    task.mass_g = read.value
  }
  if (Object.hasOwn(value, 'tray_inner_mm')) {
    const read = numberField(value.tray_inner_mm, 'task.tray_inner_mm', CHAIN_INPUT_LIMITS.task.tray_inner_mm)
    if (!read.ok) return read
    task.tray_inner_mm = read.value
  }
  if (Object.hasOwn(value, 'rim_mm')) {
    const read = numberField(value.rim_mm, 'task.rim_mm', CHAIN_INPUT_LIMITS.task.rim_mm)
    if (!read.ok) return read
    task.rim_mm = read.value
  }
  if (Object.hasOwn(value, 'hold_ms')) {
    const read = integerField(value.hold_ms, 'task.hold_ms', 1)
    if (!read.ok) return read
    task.hold_ms = read.value
  }
  return { ok: true, value: task }
}

function defaultResources(): ResourceSet {
  return {
    ...DEFAULT_CHAIN.resources,
    base_mm: [...DEFAULT_CHAIN.resources.base_mm],
    grip_forces_n: [...DEFAULT_CHAIN.resources.grip_forces_n],
  }
}

function readResources(value: unknown): Read<ResourceSet> {
  if (value === null) return fail('resources', 'null_value')
  if (!record(value)) return fail('resources', 'invalid_type')
  const extra = Object.keys(value).find(key => !RESOURCE_KEYS.includes(key))
  if (extra !== undefined) return fail(`resources.${extra}`, 'unknown_field')

  const resources = defaultResources()
  if (Object.hasOwn(value, 'base_mm')) {
    const read = pairField(value.base_mm, 'resources.base_mm', CHAIN_INPUT_LIMITS.resources.base_mm)
    if (!read.ok) return read
    resources.base_mm = read.value
  }
  if (Object.hasOwn(value, 'bar_mm')) {
    const read = numberField(value.bar_mm, 'resources.bar_mm', CHAIN_INPUT_LIMITS.resources.bar_mm)
    if (!read.ok) return read
    resources.bar_mm = read.value
  }
  if (Object.hasOwn(value, 'max_link_mm')) {
    const read = numberField(value.max_link_mm, 'resources.max_link_mm',
      CHAIN_INPUT_LIMITS.resources.max_link_mm)
    if (!read.ok) return read
    resources.max_link_mm = read.value
  }
  if (Object.hasOwn(value, 'hinges')) {
    const read = integerField(value.hinges, 'resources.hinges', 0)
    if (!read.ok) return read
    resources.hinges = read.value
  }
  if (Object.hasOwn(value, 'stroke_mm')) {
    const read = numberField(value.stroke_mm, 'resources.stroke_mm', CHAIN_INPUT_LIMITS.resources.stroke_mm)
    if (!read.ok) return read
    resources.stroke_mm = read.value
  }
  if (Object.hasOwn(value, 'opening_mm')) {
    const read = numberField(value.opening_mm, 'resources.opening_mm', CHAIN_INPUT_LIMITS.resources.opening_mm)
    if (!read.ok) return read
    resources.opening_mm = read.value
  }
  if (Object.hasOwn(value, 'pad_friction')) {
    const read = numberField(value.pad_friction, 'resources.pad_friction',
      CHAIN_INPUT_LIMITS.resources.pad_friction)
    if (!read.ok) return read
    resources.pad_friction = read.value
  }
  if (Object.hasOwn(value, 'grip_forces_n')) {
    const read = forceList(value.grip_forces_n)
    if (!read.ok) return read
    resources.grip_forces_n = read.value
  }
  return { ok: true, value: resources }
}

function defaultWorld(): ChainInput['world'] {
  return { ...DEFAULT_CHAIN.world, offset_mm: [...DEFAULT_CHAIN.world.offset_mm] }
}

function readWorld(value: unknown): Read<ChainInput['world']> {
  if (value === null) return fail('world', 'null_value')
  if (!record(value)) return fail('world', 'invalid_type')
  for (const key of Object.keys(value)) {
    // The synthesis world has no reverse mounting; that belongs to the old
    // slider experiment and must not leak in through a reused object.
    if (REVERSE_KEYS.includes(key)) return fail(`world.${key}`, 'reverse_not_allowed')
    if (!WORLD_KEYS.includes(key)) return fail(`world.${key}`, 'unknown_field')
  }

  const world = defaultWorld()
  if (Object.hasOwn(value, 'offset_mm')) {
    const read = tripleField(value.offset_mm, 'world.offset_mm', CHAIN_INPUT_LIMITS.world.offset_mm)
    if (!read.ok) return read
    world.offset_mm = read.value
  }
  if (Object.hasOwn(value, 'friction_scale')) {
    const read = numberField(value.friction_scale, 'world.friction_scale',
      CHAIN_INPUT_LIMITS.world.friction_scale)
    if (!read.ok) return read
    world.friction_scale = read.value
  }
  if (Object.hasOwn(value, 'blind')) {
    const blind = value.blind
    if (blind === null) return fail('world.blind', 'null_value')
    if (typeof blind !== 'boolean') return fail('world.blind', 'invalid_type')
    world.blind = blind
  }
  return { ok: true, value: world }
}

/**
 * Read one synthesis request. `chat` may strip the MCP-only output choice;
 * `manual` is the desktop experiment envelope and must not contain it.
 */
export function readChainInput(value: unknown, source: ChainInputSource): ChainInputRead {
  if (value === null) return fail('input', 'null_value')
  if (!record(value)) return fail('input', 'invalid_type')

  for (const key of Object.keys(value)) {
    if (key === 'task' || key === 'resources' || key === 'world') continue
    if (key === 'output') {
      if (source === 'manual') return fail('output', 'output_not_allowed')
      if (typeof value.output !== 'string' || !OUTPUT_VALUES.includes(value.output)) {
        return fail('output', 'invalid_output')
      }
      continue
    }
    return fail(key, 'unknown_field')
  }

  if (!Object.hasOwn(value, 'task')) return fail('task', 'missing_field')
  const task = readTask(value.task)
  if (!task.ok) return task
  const resources = Object.hasOwn(value, 'resources') ? readResources(value.resources) : undefined
  if (resources && !resources.ok) return resources
  const world = Object.hasOwn(value, 'world') ? readWorld(value.world) : undefined
  if (world && !world.ok) return world

  return {
    ok: true,
    value: {
      task: task.value,
      resources: resources?.value ?? defaultResources(),
      world: world?.value ?? defaultWorld(),
    },
  }
}
