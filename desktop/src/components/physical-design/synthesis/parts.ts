import { PAD_HEIGHT_MM, sceneParts, type Finish, type Part } from '../scene-geometry'
import type { Task, Vec2, Vec3 } from '../types'
import { chainPose } from './kinematics'
import type { ChainAssembly, ChainAttempt, ChainFrame, ChainTrace } from './types'

// Millimetre geometry from body_chain.assemble and body_make.mount_tool. Each
// cut link lowers its bar by one section so the hinge shafts stay vertical; the
// rail and the wrist plate keep their fixed heights above the base.
const BAR_Z_MM = 350
const LAYER_MM = 20
const BAR_WIDTH_MM = 16
const BAR_HEIGHT_MM = 12
const CARRIAGE_Z_MM = 332
const PLATE_Z_MM = 318
const PAD_WIDTH_MM = 6
const POST_OFFSET_MM = 58

type Quaternion = NonNullable<Part['rotation']>

function aboutZ(angle: number): Quaternion {
  return [0, 0, Math.sin(angle / 2), Math.cos(angle / 2)]
}

// The free block and tray are the same objects as in the gantry scene. With no
// body, sceneParts returns only that workpiece, so both scenes share one set of
// sizes and one tray cavity. The chain frame owns the measured block pose; the
// single WXYZ -> XYZW conversion for three.js happens here.
function workpiece(task: Task, frame: ChainFrame): Part[] {
  return sceneParts({ task, body: null, frame: null }).map((part): Part => {
    if (part.id !== 'block') return part
    const [w, x, y, z] = frame.quat_wxyz
    const [bx, by, bz] = frame.block_mm
    return { ...part, center: [bx, by, bz], rotation: [x, y, z, w] }
  })
}

// Visual skins carry the machined detail of body_make but never collide. They
// are hidden with the reference toggle and excluded from the simulation audit.
function skin(parts: Part[], id: string, center: Vec3, size: Vec3, finish: Finish, yaw = 0) {
  parts.push({ id, center, size, finish, rotation: aboutZ(yaw), reference: true })
}

// Three cylinders share local Y as their long axis; the quaternion turns that
// axis upright so a hinge shaft spans the layers it joins.
function hub(parts: Part[], id: string, point: Vec2, z: number, diameter: number, height: number, finish: Finish) {
  parts.push({
    id,
    center: [point[0], point[1], z],
    size: [diameter, height, diameter],
    finish,
    round: true,
    rotation: [Math.SQRT1_2, 0, 0, Math.SQRT1_2],
    reference: true,
  })
}

// The bed has to carry the post, both task points and the tray rim. The post
// sits at the base unless the chain itself occupies that column.
export function mounting(task: Task, body: ChainAssembly) {
  const [bx, by] = body.base_mm
  const axisY = by + (body.links_mm.length ? 0 : POST_OFFSET_MM)
  const width = task.tray_inner_mm / 2 + 4
  const half = task.size_mm / 2
  const axis = (base: number, start: number, end: number) => {
    const lo = Math.min(base - 31, start - half, end - width) - 24
    const hi = Math.max(base + 31, start + half, end + width) + 24
    return { span: hi - lo, mid: (lo + hi) / 2 }
  }
  const x = axis(bx, task.start_mm[0], task.target_mm[0])
  const y = axis(axisY, task.start_mm[1], task.target_mm[1])
  return { x, y, axisY, height: BAR_Z_MM + body.links_mm.length * LAYER_MM }
}

function pedestal(parts: Part[], task: Task, body: ChainAssembly) {
  const { x, y, axisY, height } = mounting(task, body)
  const [bx, by] = body.base_mm
  skin(parts, 'bed', [x.mid, y.mid, -5], [x.span, y.span, 10], 'plate')
  skin(parts, 'plinth', [x.mid, y.mid, -12], [x.span - 5, y.span - 5, 6], 'slate')
  skin(parts, 'foot', [bx, axisY, 5], [54, 54, 10], 'graphite')
  skin(parts, 'post', [bx, axisY, height / 2], [29, 29, height - 12], 'alloy')
  for (const sign of [-1, 1]) {
    skin(parts, 'keyway-x' + sign, [bx + sign * 14.5, axisY, height / 2], [0.6, 6, height - 36], 'slate')
    skin(parts, 'keyway-y' + sign, [bx, axisY + sign * 14.5, height / 2], [6, 0.6, height - 36], 'slate')
  }
  skin(parts, 'mount', [bx, axisY, 17], [38, 38, 14], 'steel')
  skin(parts, 'shoulder', [bx, axisY, height - 17], [35, 35, 21], 'graphite')
  // Without a cut link the tool hangs straight from the base, so the beam is the
  // only member that reaches back to the post.
  if (!body.links_mm.length) {
    skin(parts, 'crossbeam', [bx, (axisY + by) / 2, height], [24, axisY - by + 18, 16], 'slate')
  }
}

function horizontal(parts: Part[], id: string, a: Vec2, b: Vec2, z: number, size: Vec3, finish: Finish) {
  const angle = Math.atan2(b[1] - a[1], b[0] - a[0])
  const center: Vec3 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, z]
  parts.push({ id, center, size, finish, rotation: aboutZ(angle) })
  return angle
}

function bar(parts: Part[], id: string, a: Vec2, b: Vec2, z: number, length: number, finish: Finish) {
  const angle = horizontal(parts, id, a, b, z, [length, BAR_WIDTH_MM, BAR_HEIGHT_MM], finish)
  if (length > 30) {
    // A shallow milled slot is the only break in an otherwise flat bar face.
    const center: Vec3 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, z + BAR_HEIGHT_MM / 2 + 0.2]
    skin(parts, id + '-channel', center, [length - 28, 5, 0.5], 'graphite', angle)
  }
  return angle
}

export function chainParts(task: Task, attempt: ChainAttempt, trace: ChainTrace, index: number): Part[] {
  if (attempt.id !== trace.id) throw new RangeError('机构与轨迹不匹配')
  const body = attempt.assembly
  const { points, railEnd, carriage, toolYaw } = chainPose(body, trace, index)
  const frame = trace.frames[index]!
  const parts = workpiece(task, frame)
  pedestal(parts, task, body)

  const n = body.links_mm.length
  for (const [i, length] of body.links_mm.entries()) {
    const z = BAR_Z_MM + (n - i) * LAYER_MM
    const p = points[i]!
    bar(parts, 'bar_' + i, p, points[i + 1]!, z, length, i % 2 ? 'steel' : 'alloy')
    // The base shaft only spans its own layer; every later shaft must reach the
    // bar above and below it, otherwise the chain reads as disconnected.
    hub(parts, 'pivot-' + i, p, z + (i ? 10 : 0), 29, i ? 36 : 19, 'slate')
    hub(parts, 'cover-' + i, p, z + (i ? 29 : 11), 23, 3, 'alloy')
    hub(parts, 'pin-' + i, p, z + (i ? 31 : 13), 12, 2, 'index')
  }

  // The rail rotates with the last bar; only the carriage travels. The runner
  // uses the measured reach reading, never the commanded setpoint.
  const tip = points[n]!
  const [x, y, z] = carriage
  if (body.stroke_mm) {
    const yaw = horizontal(parts, 'track', tip, railEnd, BAR_Z_MM, [body.stroke_mm, 18, 12], 'steel')
    parts.push({ id: 'runner', center: [x, y, CARRIAGE_Z_MM], size: [22, 24, 12], finish: 'slate', rotation: aboutZ(yaw) })
    skin(parts, 'shoe', [x, y, CARRIAGE_Z_MM + 9], [25, 19, 6], 'graphite', yaw)
    if (n) hub(parts, 'track-mount', tip, BAR_Z_MM + 10, 23, 30, 'slate')
  }

  const turn = aboutZ(toolYaw)
  if (n) {
    parts.push({ id: 'wrist_plate', center: [x, y, PLATE_Z_MM], size: [26, 26, 10], finish: 'steel', rotation: turn })
    // A level wrist needs a visible drive between the last bar and its plate.
    if (!body.stroke_mm) {
      hub(parts, 'end-drive', tip, PLATE_Z_MM + 31, 24, 54, 'slate')
      hub(parts, 'end-cap', tip, PLATE_Z_MM + 60, 19, 4, 'index')
    } else {
      hub(parts, 'coupler', [x, y], PLATE_Z_MM + 6.5, 18, 3, 'graphite')
    }
  }

  // The lift belongs to the carriage; the palm and pads use the displaced tool
  // site. The fixed guide tube hangs from the plate or the reach runner and the
  // lift slides inside it, so the cover length does not change with z.
  parts.push({ id: 'lift', center: [x, y, z + 118], size: [16, 16, 120], finish: 'steel', rotation: turn })
  skin(parts, 'sleeve', [x, y, n ? 243 : 256], [22, 22, 142], 'alloy', toolYaw)
  skin(parts, 'sleeve-collar', [x, y, n ? 174 : 187], [24, 24, 7], 'graphite', toolYaw)

  const [tx, ty, tz] = frame.tcp_mm
  const width = body.opening_mm + 24
  parts.push({ id: 'palm', center: [tx, ty, tz + 51], size: [width, 20, 12], finish: 'alloy', rotation: turn })
  skin(parts, 'palm-mount', [x, y, z + 58], [25, 21, 8], 'slate', toolYaw)
  skin(parts, 'jaw-track', [tx, ty, tz + 44], [width - 1, 19, 2], 'graphite', toolYaw)
  for (const [i, id] of ['finger_l', 'finger_r'].entries()) {
    // Signed inner faces about the TCP, then half a pad outward on each side.
    // An eccentric grasp therefore keeps both pads separated off-centre.
    const offset = frame.finger_offsets_mm[i]! + (i ? PAD_WIDTH_MM / 2 : -PAD_WIDTH_MM / 2)
    const px = tx + offset * Math.cos(toolYaw)
    const py = ty + offset * Math.sin(toolYaw)
    parts.push({ id, center: [px, py, tz], size: [PAD_WIDTH_MM, 16, PAD_HEIGHT_MM], finish: 'rubber', rotation: turn })
    skin(parts, 'arm-' + i, [px, py, tz + 23], [6, 13, 26], 'steel', toolYaw)
    skin(parts, 'slide-' + i, [px, py, tz + 39], [11, 18, 8], 'slate', toolYaw)
    skin(parts, 'pad-' + i, [px, py, tz + 11], [6.2, 15, 2], 'index', toolYaw)
  }
  return parts
}
