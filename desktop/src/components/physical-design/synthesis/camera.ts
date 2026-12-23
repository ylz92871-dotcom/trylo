import { fitProjection, type Orbit, type Projection, type Viewport } from '../scene-projection'
import type { Task, Vec3 } from '../types'
import { chainPose } from './kinematics'
import { mounting } from './parts'
import type { ChainAttempt, ChainTrace } from './types'

interface Bounds {
  whole: Vec3[]
  detail: Vec3[]
  bearing: number
}

// A recording is immutable after readChainRun. Retain only bounding corners,
// not the full per-frame mesh inventory. A new assignment invalidates the fit.
const cache = new WeakMap<ChainTrace, { task: Task; attempt: ChainAttempt; bounds: Bounds }>()

function sweep() {
  let left = Infinity, back = Infinity, low = Infinity
  let right = -Infinity, front = -Infinity, high = -Infinity
  return {
    add(x: number, y: number, z0: number, z1: number, dx: number, dy = dx) {
      left = Math.min(left, x - dx)
      right = Math.max(right, x + dx)
      back = Math.min(back, y - dy)
      front = Math.max(front, y + dy)
      low = Math.min(low, z0)
      high = Math.max(high, z1)
    },
    corners() {
      const points: Vec3[] = []
      if (left <= right) {
        for (const x of [left, right])
          for (const y of [back, front])
            for (const z of [low, high]) points.push([x, y, z])
      }
      return points
    },
  }
}

export function chainBounds(task: Task, attempt: ChainAttempt, trace: ChainTrace): Bounds {
  if (trace.id !== attempt.id || !trace.frames.length) throw new RangeError('缺少当前机构的测量记录')
  const previous = cache.get(trace)
  if (previous?.task === task && previous.attempt === attempt) return previous.bounds

  const body = attempt.assembly
  const [sx, sy] = task.start_mm
  const [tx, ty] = task.target_mm
  const [bx] = body.base_mm
  const bed = mounting(task, body)
  const base = sweep(), post = sweep(), tray = sweep()
  base.add(bed.x.mid, bed.y.mid, -15, 0, bed.x.span / 2, bed.y.span / 2)
  post.add(bx, bed.axisY, 0, bed.height + 16, 27)
  tray.add(tx, ty, 0, task.rim_mm, task.tray_inner_mm / 2 + 4)
  const joints = Array.from({ length: body.links_mm.length + 1 }, sweep)
  const rail = sweep(), lift = sweep(), gripper = sweep(), block = sweep(), working = sweep()
  const palm = Math.hypot(body.opening_mm / 2 + 12, 10)
  let jawAxis: number | undefined
  for (const [i, frame] of trace.frames.entries()) {
    const { points, carriage, railEnd, toolYaw } = chainPose(body, trace, i)
    if (frame.phase === 'close') jawAxis = toolYaw
    for (const [j, [x, y]] of points.entries()) {
      const h = bed.height - 20 * j
      joints[j]!.add(x, y, h - 12, h + (j ? 33 : 15), 15)
    }
    if (body.stroke_mm) rail.add(railEnd[0], railEnd[1], 344, 357, 10)
    const [cx, cy, cz] = carriage
    lift.add(cx, cy, cz + 54, Math.max(cz + 178, 344), 20)
    const [x, y, z] = frame.tcp_mm
    const [blx, bly, blz] = frame.block_mm
    const [hx, hy, hz] = frame.half_extent_mm
    block.add(blx, bly, blz - hz, blz + hz, hx, hy)
    const [l, r] = frame.finger_offsets_mm
    const radius = Math.max(palm, Math.hypot(Math.max(-l, r) + 9, 9))
    gripper.add(x, y, z - 10, z + 62, radius)
    // The high parked tool can leave the close-up. Do not move the lens when it returns.
    if (frame.phase !== 'initial' && frame.phase !== 'approach') working.add(x, y, z - 10, z + 65, radius)
  }

  const route = Math.atan2(ty - sy, tx - sx)
  const behind = (tx - sx) * (bed.axisY - sy) - (ty - sy) * (bx - sx)
  // Keep the post behind the transfer, then align screen X with the jaw
  // opening at closure. Looking along a diagonal route can hide a finger.
  const forward = route + (behind < 0 ? Math.PI : 0)
  const jaw = jawAxis ?? forward
  const bearing = jaw + (Math.cos(forward - jaw) < 0 ? Math.PI : 0)
  const floor = [...tray.corners(), ...block.corners()]
  const bounds = {
    whole: [...floor, ...base.corners(), ...post.corners(), ...joints.flatMap(j => j.corners()),
      ...rail.corners(), ...lift.corners(), ...gripper.corners()],
    detail: [...floor, ...working.corners()],
    bearing,
  }
  cache.set(trace, { task, attempt, bounds })
  return bounds
}

export function chainCamera(bounds: Bounds, size: Viewport, orbit: Orbit): Projection {
  const points = orbit.detail ? bounds.detail : bounds.whole
  const angle = bounds.bearing + orbit.turn - (orbit.detail ? 0.23 : 0.64)
  return fitProjection(points, size, orbit, angle, 0.94)
}
