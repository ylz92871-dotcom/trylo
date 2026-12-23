import type { Finish, Part } from './scene-geometry'
import type { Body, Task, Vec3 } from './types'

// The support envelope clears the available stroke and the task footprint.
// Its overhang, cross sections and mountings are illustrative, not MJCF bodies.
export function fixtureSize(task: Task, body: Body) {
  const rim = task.tray_inner_mm / 2 + 4
  const stock = task.size_mm / 2
  const travel = body.span_mm / 2
  const y = body.rail_y_mm
  const post = Math.max(
    travel + 44,
    Math.abs(task.target_mm[0]) + rim + 30,
    Math.abs(task.start_mm[0]) + stock + 30,
  )
  const depth = Math.max(
    90,
    Math.abs(task.start_mm[1] - y) + stock + 18,
    Math.abs(task.target_mm[1] - y) + rim + 18,
    body.axes === 'xyz' ? travel + 34 : 0,
  )
  return { post, halfWidth: post + 28, depth, y }
}

export function referenceFrame(task: Task, body: Body, encoder: Vec3): Part[] {
  const { post, halfWidth, depth, y } = fixtureSize(task, body)
  const [lx, ly, lz] = encoder
  const parts: Part[] = []
  const span = body.span_mm
  const xyz = body.axes === 'xyz'
  const boss = xyz ? 369 : 389
  function add(id: string, center: Vec3, size: Vec3, finish: Finish, round = false) {
    parts.push({ id, center, size, finish, round, reference: true })
  }

  // The tooling plate ends at the solver's z=0 table, including the area
  // inside the tray. Its shoulder, plinth and skids stay below that plane.
  add('bed', [0, y, -5], [2 * halfWidth, 2 * depth, 10], 'plate')
  add('plinth', [0, y, -15], [2 * halfWidth - 6, 2 * depth - 6, 10], 'slate')
  add('bridge', [0, y, 420], [2 * post + 30, 34, 32], 'alloy')
  add('x-race', [0, y, 402.5], [span + 40, 24, 3], 'steel')
  add('x-channel', [0, y - 17, 420], [span + 40, 1, 8], 'slate')
  add('x-runner', [0, y - 17.4, 420], [span + 36, 1, 3], 'steel')
  add('x-bearing', [lx, y - 17, 411], [38, 5, 19], 'slate')
  add('x-cursor', [lx, y - 20, 414], [1.5, 1, 12], 'index')
  if (xyz) {
    add('y-guide', [lx, 0, 385], [30, span + 38, 8], 'steel')
    for (const s of [-1, 1]) {
      add('y-spline' + s, [lx + s * 16, 0, 382], [5, span + 38, 14], 'alloy')
      add('y-stop' + s, [lx, s * (span / 2 + 21), 382], [37, 6, 15], 'slate')
    }
  }

  // A fixed guide behind the lift and a moving shoe overlap throughout the
  // 0..180 mm stroke. The guide never changes length as the encoder moves.
  add('z-bracket', [lx, ly + 10, boss - 6], [35, 42, 12], 'slate')
  add('z-guide', [lx, ly + 23, (boss + 131) / 2], [23, 15, boss - 155], 'alloy')
  add('z-stop', [lx, ly + 23, 139], [24, 16, 8], 'slate')
  add('z-shoe', [lx, ly + 4, lz + 162], [28, 32, 24], 'slate')
  add('z-lock', [lx, ly - 12, lz + 162], [21, 2, 13], 'steel')
  for (const s of [-1, 1]) {
    const x = s * post
    add('z-way' + s, [lx + s * 7, ly + 15, (boss + 131) / 2], [3, 3, boss - 155], 'steel')
    add('x-pin' + s, [lx + s * 12, y - 20, 411], [4, 1, 4], 'steel', true)
    add('z-pin' + s, [lx + s * 7, ly - 13.1, lz + 162], [3, 1, 3], 'graphite', true)
    add('cap-base' + s, [x, y, 7], [46, 113, 14], 'slate')
    add('post-socket' + s, [x, y, 22], [36, 46, 16], 'steel')
    add('post' + s, [x, y, 212], [28, 32, 364], 'alloy')
    add('seat' + s, [x, y, 399], [33, 38, 10], 'slate')
    add('endplate' + s, [x, y - 17, 420], [28, 4, 32], 'slate')
    add('stopper' + s, [s * (span / 2 + 24), y, 399], [7, 26, 10], 'graphite')
    for (const t of [-1, 1]) {
      const id = s + '/' + t
      add('column-slot' + id, [x + t * 7, y - 16, 212], [3, 1, 364], 'steel')
      add('keyway' + id, [x - 14, y + t * 8, 212], [1, 3, 364], 'steel')
      add(
        'bed-groove' + id,
        [s * (post - 7), y + t * (depth / 2 + 29), 0],
        [2.2, depth - 58, 0.25],
        'steel',
      )
      add('foot' + id, [x, y + t * (depth - 23), -24], [32, 28, 8], 'graphite')
      add('fastener' + id, [x + t * 8, y - 19.3, 420], [5, 1.4, 5], 'steel', true)
    }
  }
  return parts
}
