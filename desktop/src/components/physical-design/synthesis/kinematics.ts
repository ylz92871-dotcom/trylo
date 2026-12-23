import type { Vec2, Vec3 } from '../types'
import { axisNames, type ChainAssembly, type ChainTrace } from './types'

export interface ChainPose {
  points: Vec2[]
  railEnd: Vec2
  carriage: Vec3
  toolYaw: number
}

// The renderer consumes a validated, immutable recording. Never substitute a
// commanded position when a device reading or an entire actuator is missing.
export function chainPose(assembly: ChainAssembly, trace: ChainTrace, index: number): ChainPose {
  const q = trace.frames[index]?.joints_si
  const names = axisNames(assembly)
  if (!Number.isInteger(index) || !q || q.length !== names.length || trace.axes.length !== names.length
    || !names.every((name, i) => trace.axes[i] === name && Number.isFinite(q[i]))) {
    throw new RangeError('关节读数与机构不匹配')
  }
  let [x, y] = assembly.base_mm
  const points: Vec2[] = [[x, y]]
  let yaw = 0
  let i = 0
  for (const length of assembly.links_mm) {
    yaw += q[i++]!
    x += length * Math.cos(yaw)
    y += length * Math.sin(yaw)
    points.push([x, y])
  }

  // A telescopic rail rotates with the last bar. Only the carriage slides.
  // Readings are SI; this layer alone converts reach and lift to millimetres.
  const dx = Math.cos(yaw)
  const dy = Math.sin(yaw)
  const stroke = assembly.stroke_mm
  const travel = stroke ? q[i++]! * 1000 : 0
  const toolYaw = assembly.links_mm.length ? yaw + q[i++]! : 0
  return {
    points,
    railEnd: [x + stroke * dx, y + stroke * dy],
    carriage: [x + travel * dx, y + travel * dy, q[i]! * 1000],
    toolYaw,
  }
}
