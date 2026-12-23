import { PAD_HEIGHT_MM, type SceneInput } from './scene-geometry'
import type { Projection } from './scene-projection'
import type { Frame, Vec3 } from './types'

export interface TraceInput {
  frames?: readonly Frame[]
  index?: number
}

function position(point?: Vec3) {
  return point?.length === 3 && point.every(Number.isFinite)
}

function observed(frame?: Frame | null): frame is Frame {
  return (
    !!frame && Number.isFinite(frame.t_ms) && !!position(frame.tcp_mm) && !!position(frame.block_mm)
  )
}

export function traceSample(
  { task, body, frame, frames, index }: SceneInput & TraceInput,
  assembled = !!body,
) {
  if (!assembled || !frames?.length || !observed(frame)) return null
  // The playback owns the clock. Never combine its current pose with a stale attempt.
  const cursor = index ?? frames.indexOf(frame)
  if (
    !Number.isInteger(cursor) ||
    cursor < 0 ||
    cursor >= frames.length ||
    frames[cursor] !== frame
  )
    return null
  return { frame, frames, cursor, side: task.size_mm }
}

type Sample = NonNullable<ReturnType<typeof traceSample>>

// World Z support of a rotated cube, using row 3 of the WXYZ rotation matrix.
// Missing contact alone can be a brief force fluctuation during a good lift.
function aboveBlock(frame: Frame, side: number) {
  if (frame.phase !== 'lift' && frame.phase !== 'transfer') return false
  const [w, x, y, z] = frame.quat_wxyz
  const norm2 = w * w + x * x + y * y + z * z
  if (!(norm2 > 0 && Number.isFinite(norm2))) return false
  const k = 2 / norm2
  const extent =
    Math.abs(k * (x * z - w * y)) +
    Math.abs(k * (y * z + w * x)) +
    Math.abs(1 - k * (x * x + y * y))
  return frame.tcp_mm[2] - PAD_HEIGHT_MM / 2 > frame.block_mm[2] + (side * extent) / 2
}

function trail(camera: Projection) {
  let d = ''
  let last = ''
  return {
    add(point: Vec3, continuous: boolean) {
      const [x, y] = camera.project(point)
      const pair = Math.round(x * 100) / 100 + ',' + Math.round(y * 100) / 100
      if (!continuous || pair !== last) d += (continuous ? 'L' : 'M') + pair
      last = pair
    },
    finish(point: Vec3) {
      const [x, y] = camera.project(point)
      return { d, x, y }
    },
  }
}

// Only the observed prefix is eligible. Preserve gaps in the 10 ms service
// stream even when both endpoints project onto the same screen pixel.
export function projectTrace({ frame, frames, cursor, side }: Sample, camera: Projection) {
  const tool = trail(camera)
  const block = trail(camera)
  let previous: number | undefined
  let separation: { x: number; y: number; time: number } | undefined
  for (let i = 0; i <= cursor; i++) {
    const sample = frames[i]
    if (!observed(sample) || sample.t_ms > frame.t_ms) {
      previous = undefined
      continue
    }
    const continuous = previous !== undefined && sample.t_ms - previous === 10
    tool.add(sample.tcp_mm, continuous)
    block.add(sample.block_mm, continuous)
    if (!separation && aboveBlock(sample, side)) {
      const [x, y] = camera.project(sample.tcp_mm)
      separation = { x, y, time: sample.t_ms }
    }
    previous = sample.t_ms
  }
  const [x, y, z] = frame.tcp_mm
  const [bx, by, bz] = frame.block_mm
  return {
    tool: tool.finish(frame.tcp_mm),
    block: block.finish(frame.block_mm),
    time: frame.t_ms,
    distance: Math.hypot(x - bx, y - by, z - bz),
    separation,
  }
}

export type ProjectedTrace = ReturnType<typeof projectTrace>
