import type { ToolMessage } from '../chat/types'
import { record } from './body-result-call'
import {
  type ArmFrame, type Links, type Pair, formatMeasure, forward, solveTarget, withinRange,
} from './arm-preview-geometry'
import { matchesPassiveModel } from './arm-preview-model'

const tools = ['evaluate_design', 'screen_arm', 'arm_mjcf', 'trajectory_loads'] as const
type Kind = typeof tools[number]
type Motion = { segment: number; peaks: Pair; times: Pair; margins?: Pair }
export type ArmPreviewData = Links & {
  kind: Kind
  frames: readonly ArmFrame[]
  motion?: Motion
  staticPeaks?: Pair
  rejected: number
}
type Fields = Record<string, unknown>

function call(message: ToolMessage) {
  let { tool, input } = message
  if (tool === 'mcp_call_tool') {
    if (!record(input) || !record(input.arguments) || typeof input.name !== 'string' ||
      Object.keys(input).some(key => key !== 'name' && key !== 'arguments')) return null
    tool = input.name
    input = input.arguments
  }
  const kind = tools.find(name => tool === 'mcp__trylo-body__' + name)
  return kind ? { kind, input } : null
}

export function isArmPreviewCall(message: ToolMessage): boolean {
  return !!call(message)
}

function output(message: ToolMessage): Fields | null {
  if (message.status !== 'done' || message.truncated || message.outputError) return null
  const values: unknown[] = []
  const texts = new Set<string>()
  if (message.outputText !== undefined) {
    if (typeof message.outputText !== 'string') return null
    if (message.outputText.trim()) texts.add(message.outputText)
  }
  if (message.outputContent !== undefined && !Array.isArray(message.outputContent)) return null
  for (const block of message.outputContent ?? []) {
    if (!record(block)) return null
    if (block.type === 'text' && typeof block.text === 'string') texts.add(block.text)
    else if (block.type === 'structured' && record(block.value)) values.push(block.value)
    else return null
  }
  try {
    for (const text of texts) values.push(JSON.parse(text))
    const first = values[0]
    if (!record(first)) return null
    return values.slice(1).every(v => JSON.stringify(v) === JSON.stringify(first)) ? first : null
  } catch {
    return null
  }
}

function positive(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0
}

function pair(v: unknown): v is Pair {
  return Array.isArray(v) && v.length === 2 && Number.isFinite(v[0]) && Number.isFinite(v[1])
}

function pairs(v: unknown, minimum: number): v is Pair[] {
  return Array.isArray(v) && v.length >= minimum && Array.from(v).every(pair)
}

function close(a: number, b: number, scale = Math.max(Math.abs(a), Math.abs(b))) {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= scale * 1e-9
}

function matches(point: Pair, target: Pair, span: number) {
  return point.every((n, i) => close(n, target[i]!, span))
}

function rejectedReason(arm: Links, entry: Fields, point: Pair): string | null {
  const r = Math.hypot(...point)
  if (entry.reason === 'joint_limit') {
    const required = entry.required_deg
    if (!pair(required) || withinRange(required) ||
      !matches(forward(arm, required).tip, point, arm.upperMm + arm.forearmMm)) return null
    return '关节超限 · 需要 ' + required.map(q => formatMeasure(q) + '°').join(' / ')
  }
  const beyond = entry.reason === 'beyond_reach'
  if (!beyond && entry.reason !== 'inside_dead_zone') return null
  const gap = beyond ? r - arm.upperMm - arm.forearmMm : Math.abs(arm.upperMm - arm.forearmMm) - r
  if (!positive(entry.shortfall_mm) || !close(entry.shortfall_mm, gap, arm.upperMm + arm.forearmMm)) return null
  return (beyond ? '超出臂长 ' : '进入内盲区 ') + formatMeasure(entry.shortfall_mm) + ' mm'
}

function pointsFor(arm: Links, targets: Pair[], reach: unknown): ArmPreviewData['frames'] | null {
  const span = arm.upperMm + arm.forearmMm
  if (!record(reach) || reach.scope !== 'Planar point reach and static gravity only, no path or collision test.' ||
    reach.targets !== targets.length || !Array.isArray(reach.rejected) ||
    reach.reached !== targets.length - reach.rejected.length || !positive(reach.moving_mass_g) ||
    !close(reach.moving_mass_g, span * 0.4 + 50 + arm.payloadG)) return null
  const { poses_deg: poses, static_peak_nm: peaks, rejected } = reach
  if (rejected.length === 0) {
    if (!pairs(poses, targets.length) || poses.length !== targets.length ||
      !pair(peaks) || peaks.some(n => n < 0) ||
      poses.some((pose, i) => !withinRange(pose) || !matches(forward(arm, pose).tip, targets[i]!, span))) return null
    return targets.map((target, i) => ({ target, pose: poses[i]! }))
  }

  if (poses !== null || peaks !== null) return null
  const failures = new Map<number, string>()
  for (const entry of rejected) {
    if (!record(entry) || typeof entry.index !== 'number' || !Number.isInteger(entry.index) ||
      failures.has(entry.index) || !pair(entry.point_mm)) return null
    const point = targets[entry.index]
    if (!point || !matches(entry.point_mm, point, 0)) return null
    const issue = rejectedReason(arm, entry, point)
    if (!issue) return null
    failures.set(entry.index, issue)
  }
  const frames: ArmFrame[] = []
  for (const [index, target] of targets.entries()) {
    const issue = failures.get(index)
    const pose = issue ? null : solveTarget(arm, target)
    if (!issue && (!pose || !withinRange(pose))) return null
    frames.push({ target, pose, issue })
  }
  return frames
}

function readMotion(arm: Links, m: unknown, count: number, segment: number): Motion | null {
  if (!record(m) || !record(m.assumptions) || !pair(m.peak_nm) || m.peak_nm.some(n => n < 0) ||
    !pair(m.peak_time_s) || m.peak_time_s.some(t => t < 0 || t > segment * (count - 1)) ||
    !Array.isArray(m.order) || m.order.length !== 2 || m.order[0] !== 'shoulder' || m.order[1] !== 'elbow' ||
    m.segment_s !== segment || !positive(m.sample_step_s) || !close(m.sample_step_s, segment / 200) ||
    m.sample_count !== (count - 1) * 200 + 1 || !Number.isFinite(segment * (count - 1))) return null
  const meta = m.assumptions
  if (meta.plane !== 'XZ, zero along +X, rotation about -Y, relative elbow' ||
    meta.trajectory !== 'Rest-to-rest quintic per joint and segment, sampled absolute peaks' ||
    meta.gravity_m_s2 !== 9.81 || meta.elbow_kg !== 0.05 || meta.link_density_kg_m !== 0.4 ||
    !pair(meta.link_lengths_m) || meta.link_lengths_m[0] !== arm.upperMm / 1000 ||
    meta.link_lengths_m[1] !== arm.forearmMm / 1000 || meta.tip_payload_kg !== arm.payloadG / 1000) return null
  return { segment, peaks: m.peak_nm, times: m.peak_time_s }
}

export function parseArmPreview(message: ToolMessage): ArmPreviewData | null {
  const invocation = call(message)
  if (!invocation || !record(invocation.input)) return null
  const { kind, input } = invocation
  const result = output(message)
  const { upper_mm: upperMm, forearm_mm: forearmMm, payload_g: payloadG,
    targets_mm: targets, segment_s: segment, poses_deg: poses, limits_nm: limits } = input
  if (!result || !positive(upperMm) || !positive(forearmMm) || !Number.isFinite(upperMm + forearmMm) ||
    typeof payloadG !== 'number' || !Number.isFinite(payloadG) || payloadG < 0) return null
  const extra = {
    arm_mjcf: [], evaluate_design: ['targets_mm', 'segment_s', 'limits_nm'],
    screen_arm: ['targets_mm'], trajectory_loads: ['poses_deg', 'segment_s'],
  }
  if (Object.keys(input).some(k => !['upper_mm', 'forearm_mm', 'payload_g', ...extra[kind]].includes(k))) return null
  const arm = { upperMm, forearmMm, payloadG, kind, rejected: 0 }
  if (kind === 'arm_mjcf') {
    if (Object.keys(result).length !== 1 || !matchesPassiveModel(result.xml, arm)) return null
    return { ...arm, frames: [{ pose: [0, 0], target: [upperMm + forearmMm, 0] }] }
  }
  if (kind === 'trajectory_loads') {
    if (!pairs(poses, 2) || !poses.every(withinRange) || !positive(segment)) return null
    const motion = readMotion(arm, result, poses.length, segment)
    const frames = poses.map(pose => ({ pose, target: forward(arm, pose).tip }))
    return motion ? { ...arm, frames, motion } : null
  }
  if (!pairs(targets, kind === 'screen_arm' ? 1 : 2)) return null
  const reach = kind === 'screen_arm' ? result : result.reach
  const frames = pointsFor(arm, targets, reach)
  if (!frames || !record(reach)) return null
  const rejected = frames.filter(f => f.issue).length
  if (kind === 'screen_arm') {
    const staticPeaks = pair(reach.static_peak_nm) ? reach.static_peak_nm : undefined
    return { ...arm, frames, rejected, staticPeaks }
  }
  if (result.scope !== 'Sampled ideal rigid-body screen only. No collision or hardware validation.' ||
    !pair(limits) || !limits.every(positive) || !positive(segment)) return null
  if (rejected) {
    return result.status === 'fail' && result.motion === null && !('margin_nm' in result) &&
      !('over_limit' in result) ? { ...arm, frames, rejected } : null
  }

  const motion = readMotion(arm, result.motion, frames.length, segment)
  const margins = result.margin_nm
  if (!motion || !pair(margins) || !margins.every((n, i) => close(n, limits[i]! - motion.peaks[i]!))) return null
  const exceeded = ['shoulder', 'elbow'].filter((_, i) => margins[i]! < 0)
  if (result.status !== (exceeded.length ? 'fail' : 'pass') ||
    JSON.stringify(result.over_limit) !== JSON.stringify(exceeded)) return null
  return { ...arm, frames, motion: { ...motion, margins } }
}
