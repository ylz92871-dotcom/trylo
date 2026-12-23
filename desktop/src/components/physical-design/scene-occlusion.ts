import type { Part } from './scene-geometry'
import type { Vec3 } from './types'

interface Face {
  part: Part
  index: number
  vertices: Vec3[]
}

// In screen space each vertex stores (u, v, depth). Comparing centroid depths
// alone can put a far-side bolt in front of the housing or a block above a rim.
export function side(a: Vec3, b: Vec3, p: Vec3) {
  return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])
}

function depthAt(vertices: Vec3[], p: Vec3) {
  const a = vertices[0]!,
    b = vertices[1]!,
    c = vertices[2]!
  return a[2] + (side(a, p, c) * (b[2] - a[2]) + side(a, b, p) * (c[2] - a[2])) / side(a, b, c)
}

// Clip two convex projected faces. Their shared interior is the only place
// where the paint order matters. Depth is affine for orthographic projection.
function overlap(subject: Vec3[], clip: Vec3[]) {
  let points = subject
  let a = clip[clip.length - 1]!
  for (const b of clip) {
    const next: Vec3[] = []
    let p = points[points.length - 1]!
    let d = side(a, b, p)
    for (const q of points) {
      const e = side(a, b, q)
      if (d < 0 !== e < 0) {
        const t = d / (d - e)
        next.push([p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1]), 0])
      }
      if (e < 0) next.push(q)
      p = q
      d = e
    }
    if (next.length < 3) return
    points = next
    a = b
  }
  const center: Vec3 = [0, 0, 0]
  for (const p of points) {
    center[0] += p[0] / points.length
    center[1] += p[1] / points.length
  }
  return center
}

export function paintOrder(faces: Face[]) {
  const rows = faces.map(({ vertices, part, index }) => {
    const x = vertices.map((p) => p[0]),
      y = vertices.map((p) => p[1])
    return {
      vertices,
      part,
      index,
      x0: Math.min(...x),
      x1: Math.max(...x),
      y0: Math.min(...y),
      y1: Math.max(...y),
      behind: [] as number[],
    }
  })
  rows.forEach((a, i) => {
    for (let j = 0; j < i; j++) {
      const b = rows[j]!
      if (a.part === b.part || a.x1 <= b.x0 || a.x0 >= b.x1 || a.y1 <= b.y0 || a.y0 >= b.y1)
        continue
      const point = overlap(a.vertices, b.vertices)
      if (!point) continue
      if (depthAt(a.vertices, point) > depthAt(b.vertices, point)) a.behind.push(j)
      else b.behind.push(i)
    }
  })
  const ordered: number[] = []
  const seen = new Set<number>()
  function visit(i: number) {
    if (seen.has(i)) return
    seen.add(i)
    rows[i]!.behind.forEach(visit)
    ordered.push(i)
  }
  rows.forEach((_, i) => visit(i))
  return ordered.map((i) => {
    const { part, index, vertices } = rows[i]!
    return {
      part,
      index,
      points: vertices.map(([x, y]) => x.toFixed(2) + ',' + y.toFixed(2)).join(' '),
    }
  })
}
