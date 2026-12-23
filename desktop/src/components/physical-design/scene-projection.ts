import type { Part, SceneInput } from './scene-geometry'
import { paintOrder, side } from './scene-occlusion'
import { fixtureSize } from './scene-framework'
import type { Vec3 } from './types'

export const DEFAULT_VIEW = { turn: 0, elevation: 0.42, zoom: 1, detail: false, panX: 0, panY: 0 }
export const DETAIL_VIEW = { ...DEFAULT_VIEW, detail: true }
export type Orbit = typeof DEFAULT_VIEW
export interface Viewport {
  width: number
  height: number
}

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

// Store offsets in viewport fractions so a sidebar resize preserves the focus.
// Dropping back to the fitted size also clears any off-centre wheel anchor.
export function zoomAt(view: Orbit, factor: number, x = 0, y = 0): Orbit {
  const zoom = Math.max(0.25, Math.min(8, view.zoom * factor))
  const ratio = zoom / view.zoom
  const limit = Math.max(0, (zoom - 1) / 2)
  const offset = (pan: number, anchor: number) =>
    limit ? Math.max(-limit, Math.min(limit, pan * ratio + anchor * (1 - ratio))) : 0
  return { ...view, zoom, panX: offset(view.panX, x), panY: offset(view.panY, y) }
}

export function cameraFor(
  { task, body, frame }: SceneInput,
  viewport: Viewport,
  orbit: Orbit,
) {
  const [sx, sy] = task.start_mm
  const [tx, ty] = task.target_mm
  // Keep the route roughly horizontal even when the task runs along Y.
  const assembly = body && !orbit.detail
  const bearing = (assembly ? -0.48 : Math.atan2(ty - sy, tx - sx) - 0.29) + orbit.turn
  const points: Vec3[] = []
  function fit(x: number, y: number, z: number, halfX: number, halfY: number) {
    for (const i of [-1, 1])
      for (const j of [-1, 1]) {
        points.push([x + halfX * i, y + halfY * j, z])
      }
  }
  const tray = task.tray_inner_mm / 2 + 4
  const side = task.size_mm / 2
  for (const z of [0, task.rim_mm]) fit(tx, ty, z, tray, tray)
  for (const z of [0, task.size_mm]) fit(sx, sy, z, side, side)
  if (body && assembly) {
    const { halfWidth, depth, post, y } = fixtureSize(task, body)
    fit(0, y, -28, halfWidth, depth)
    fit(0, y, 436, post + 16, 20)
    if (body.axes === 'xyz') fit(0, 0, 389, body.span_mm / 2 + 20, body.span_mm / 2 + 25)
  } else if (body) {
    // Keep framing stationary over the carry. The high home pose can start
    // outside that envelope, especially on a route away from the origin.
    const high = task.rim_mm + task.size_mm / 2 + 98
    const half = body.opening_mm / 2 + 12
    for (const [x, y] of [task.start_mm, task.target_mm]) {
      fit(x, y, 0, half, 10)
      fit(x, y, high, half, 10)
    }
    const [x, y, z] = frame?.tcp_mm ?? [0, body.rail_y_mm, 140]
    fit(x, y, z + 63, half, 10)
  }
  return fitProjection(points, viewport, orbit, bearing, body ? 0.94 : 0.78)
}

// The two mechanisms differ only in their framing points. Both render paths
// must share the same orthographic basis, zoom anchor and floor transform.
export function fitProjection(
  points: readonly Vec3[],
  { width, height }: Viewport,
  orbit: Orbit,
  bearing: number,
  fill: number,
) {
  const a = Math.cos(bearing), b = Math.sin(bearing)
  const c = Math.cos(orbit.elevation), d = Math.sin(orbit.elevation)
  const right: Vec3 = [a, b, 0]
  const up: Vec3 = [-b * d, a * d, c]
  const eye: Vec3 = [b * c, -a * c, d]
  let left = Infinity, bottom = Infinity, top = -Infinity, farRight = -Infinity
  for (const point of points) {
    const u = dot(point, right), v = dot(point, up)
    left = Math.min(left, u)
    bottom = Math.min(bottom, v)
    farRight = Math.max(farRight, u)
    top = Math.max(top, v)
  }
  const du = farRight - left, dv = top - bottom
  const scale = Math.min(width / du, height / dv) * orbit.zoom * fill
  // A collapsed panel has no camera yet. The view withholds rendering until
  // layout returns, but keep the degenerate projection finite so a stray frame
  // cannot poison the SVG output with NaN.
  const centerX = left + du / 2 - (scale ? (orbit.panX * width) / scale : 0)
  const centerY = bottom + dv / 2 + (scale ? (orbit.panY * height) / scale : 0)
  function project(p: Vec3): Vec3 {
    return [
      width / 2 + (dot(p, right) - centerX) * scale,
      height / 2 - (dot(p, up) - centerY) * scale,
      dot(p, eye),
    ]
  }
  const [ox, oy] = project([0, 0, 0])
  const floor =
    'matrix(' + [a * scale, b * d * scale, b * scale, -a * d * scale, ox, oy].join(' ') + ')'
  return { width, height, eye, up, right, scale, project, centerX, centerY, floor }
}

export type Projection = ReturnType<typeof cameraFor>

// Rotate each box vertex by MuJoCo's orientation before projecting. WebGL uses
// the same XYZW tuple, so changing renderers cannot change the apparent pose.
function vertex(part: Part, index: number): Vec3 {
  const x = (index & 1 ? 0.5 : -0.5) * part.size[0]
  const y = (index & 2 ? 0.5 : -0.5) * part.size[1]
  const z = (index & 4 ? 0.5 : -0.5) * part.size[2]
  return worldPoint(part, x, y, z)
}

function worldPoint(part: Part, x: number, y: number, z: number): Vec3 {
  const [a, b, c, w] = part.rotation ?? [0, 0, 0, 1]
  const [cx, cy, cz] = part.center
  const r = 2 * (b * z - c * y),
    s = 2 * (c * x - a * z),
    t = 2 * (a * y - b * x)
  return [
    cx + x + w * r + b * t - c * s,
    cy + y + w * s + c * r - a * t,
    cz + z + w * t + a * s - b * r,
  ]
}

const faces = [
  [0, 4, 6, 2],
  [1, 3, 7, 5],
  [0, 1, 5, 4],
  [2, 6, 7, 3],
  [0, 2, 3, 1],
  [4, 5, 7, 6],
] as const

// Unlike flush bolt heads, the tall rotating hubs also expose their sides.
function hubFaces(part: Part, camera: Projection) {
  const [width, height, depth] = part.size
  const ring = (y: number) => Array.from({ length: 16 }, (_, i) => {
    const angle = i * Math.PI / 8
    return camera.project(worldPoint(part, width / 2 * Math.cos(angle), y, -depth / 2 * Math.sin(angle)))
  })
  const top = ring(height / 2), bottom = ring(-height / 2)
  const surfaces = top.map((v, i) => {
    const j = (i + 1) % top.length
    return [bottom[i]!, bottom[j]!, top[j]!, v]
  })
  surfaces.push(top, [...bottom].reverse())
  return surfaces.flatMap((vertices, index) =>
    side(vertices[0]!, vertices[1]!, vertices[2]!) < -1e-8 ? [{ part, index, vertices }] : [])
}

export function visibleFaces(parts: Part[], camera: Projection) {
  return paintOrder(
    parts.flatMap((part) => {
      if (part.round) {
        if (part.rotation) return hubFaces(part, camera)
        const [x, y, z] = part.center
        const front = y + (Math.sign(camera.eye[1]) * part.size[1]) / 2
        if (Math.abs(camera.eye[1]) < 1e-6) return []
        const vertices = Array.from({ length: 16 }, (_, i) => {
          const angle = (Math.sign(camera.eye[1]) * i * Math.PI) / 8
          return camera.project([
            x + (Math.sin(angle) * part.size[0]) / 2,
            front,
            z + (Math.cos(angle) * part.size[2]) / 2,
          ])
        })
        return [{ part, index: 2, vertices }]
      }
      const corners = Array.from({ length: 8 }, (_, index) => camera.project(vertex(part, index)))
      return faces.flatMap((indices, index) => {
        const points = indices.map((i) => corners[i]!)
        const [a, b, c] = points as [Vec3, Vec3, Vec3, Vec3]
        if (side(a, b, c) >= -1e-8) return []
        return [{ part, index, vertices: points }]
      })
    }),
  )
}
