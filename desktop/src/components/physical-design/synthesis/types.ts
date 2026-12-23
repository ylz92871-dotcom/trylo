// Front-end contract for the synthesized chain. Lengths are millimetres and
// forces newtons; *_si arrays carry actuator radians and metres.
import type { Frame, Task, Vec2, Vec3, Verdict } from '../types'

export interface ResourceSet {
  base_mm: Vec2
  bar_mm: number
  max_link_mm: number
  hinges: number
  stroke_mm: number
  opening_mm: number
  pad_friction: number
  grip_forces_n: number[]
}

export type ChainInput = {
  task: Task
  resources: ResourceSet
  world: { offset_mm: Vec3, friction_scale: number, blind: boolean }
}

export type ChainAssembly = Pick<ResourceSet, 'base_mm' | 'stroke_mm' | 'opening_mm' | 'pad_friction'> & {
  links_mm: number[]
  grip_force_n: number
}

export type ChainAttempt = {
  id: string
  choice: 'minimum_actuators' | 'change_chain' | 'increase_grip' | 'next_untried'
  assembly: ChainAssembly
  metrics: Record<string, number | string | null>
  final_mm: Vec3
  verdict: Verdict
  reason: string
}

export type ChainResult = {
  scope: 'simulation'
  task: Task
  attempts: ChainAttempt[]
  selected_id: string | null
  probes?: { command_mm: Vec3, observed_mm: Vec3 }[]
  calibration?: { offset_mm: Vec3, uncertainty_mm: number }
  verdict: Verdict
  reason: string
}

export type ChainFrame = Frame & {
  valid: true
  encoder_mm: Vec3
  half_extent_mm: Vec3
  finger_offsets_mm: Vec2
  contact_n: number
  joints_si: number[]
  command_si: number[]
  effort_si: number[]
}

export type ChainTrace = { id: string, axes: string[], frames: ChainFrame[] }

export type ChainRun = { result: ChainResult, traces: ChainTrace[] }

export type ChainSeed = { input: ChainInput, recorded?: ChainResult }

export const MIN_CUT_MM = 40

export function sameChain(a: ChainAssembly, b: ChainAssembly): boolean {
  return a.stroke_mm === b.stroke_mm && a.links_mm.length === b.links_mm.length
    && a.links_mm.every((length, index) => length === b.links_mm[index])
}

// Shared by the receipt reader and the explanation of a redesign.
export function matchesRedesign(before: ChainAssembly, after: ChainAssembly, choice: unknown): boolean {
  if (choice === 'increase_grip') return sameChain(before, after) && after.grip_force_n > before.grip_force_n
  if (choice === 'change_chain') return !sameChain(before, after)
  return choice === 'next_untried'
}

// Mirrors body_topology.DEFAULT and the task defaults in body_inputs.TASK.
export const DEFAULT_CHAIN: ChainInput = {
  task: { start_mm: [-80, 0], target_mm: [80, 0], size_mm: 30, mass_g: 65,
    tray_inner_mm: 90, rim_mm: 12, hold_ms: 400 },
  resources: { base_mm: [0, -150], bar_mm: 420, max_link_mm: 240, hinges: 3,
    stroke_mm: 100, opening_mm: 42, pad_friction: 1.1, grip_forces_n: [1, 6, 14] },
  world: { offset_mm: [0, 0, 0], friction_scale: 1, blind: false },
}

// Mirror the MJCF actuator order in body_chain.py: cut links first, then the
// optional reach slide, the leveling wrist, and finally the lift and jaws.
export function axisNames(assembly: ChainAssembly): string[] {
  const names = assembly.links_mm.map((_, index) => `turn_${index}`)
  if (assembly.stroke_mm > 0) names.push('reach')
  if (assembly.links_mm.length > 0) names.push('wrist')
  names.push('z', 'left', 'right')
  return names
}
