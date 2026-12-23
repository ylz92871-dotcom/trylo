import { planarSpacing } from './report-format'
import type { Projection } from './scene-projection'
import type { Task, Vec3 } from './types'

// Task annotations drawn on the floor plane: where the block starts, where it
// must land and the carry between them. Pure projections of the task input;
// they never imply a simulated path (the trace layer owns recorded motion).

interface RouteProps {
  camera: Projection
  task: Task
}

const TRAY_WALL_MM = 4

function footprint(task: Task) {
  const start = task.size_mm * 0.82
  const target = Math.min(task.tray_inner_mm, task.size_mm * 1.4) / 2
  return { start, target }
}

// Ground layer: rendered under the model so blocks and rims occlude it.
export function RouteGround({ camera, task }: RouteProps) {
  const [sx, sy] = task.start_mm
  const [tx, ty] = task.target_mm
  const { start, target } = footprint(task)
  const length = Math.hypot(tx - sx, ty - sy)
  const clear = length > start + target + 2
  const ux = clear ? (tx - sx) / length : 0
  const uy = clear ? (ty - sy) / length : 0
  const from = [sx + ux * start, sy + uy * start]
  const to = [tx - ux * target, ty - uy * target]
  const head = Math.min(7, length * 0.08)
  const wing = (sign: number) => {
    const angle = Math.atan2(uy, ux) + Math.PI + sign * 0.5
    return [to[0]! + Math.cos(angle) * head, to[1]! + Math.sin(angle) * head]
  }
  const [l, r] = [wing(-1), wing(1)]

  return (
    <svg aria-hidden="true" className="physical-scene__layer physical-route">
      <g transform={camera.floor}>
        <circle className="physical-route__origin" cx={sx} cy={sy} r={start} />
        <circle className="physical-route__goal" cx={tx} cy={ty} r={target} />
        <path className="physical-route__cross"
          d={`M ${tx - target * 0.45} ${ty} H ${tx + target * 0.45} M ${tx} ${ty - target * 0.45} V ${ty + target * 0.45}`} />
        {clear && <>
          <path className="physical-route__path" d={`M ${from[0]} ${from[1]} L ${to[0]} ${to[1]}`} />
          <path className="physical-route__head" d={`M ${l[0]} ${l[1]} L ${to[0]} ${to[1]} L ${r[0]} ${r[1]}`} />
        </>}
      </g>
    </svg>
  )
}

// Lowest screen point of a square floor footprint, used to hang a label below it.
function below(camera: Projection, x: number, y: number, half: number) {
  let bottom = -Infinity
  for (const i of [-1, 1]) for (const j of [-1, 1]) {
    bottom = Math.max(bottom, camera.project([x + half * i, y + half * j, 0])[1])
  }
  const [cx] = camera.project([x, y, 0])
  return { x: cx, y: bottom }
}

// Label layer: rendered above the model so text is never hidden by geometry.
export function RouteLabels({ camera, task }: RouteProps) {
  const [sx, sy] = task.start_mm
  const [tx, ty] = task.target_mm
  const origin = below(camera, sx, sy, task.size_mm * 0.82)
  const goal = below(camera, tx, ty, task.tray_inner_mm / 2 + TRAY_WALL_MM)
  const mid: Vec3 = camera.project([(sx + tx) / 2, (sy + ty) / 2, 0])
  const spaced = Math.hypot(goal.x - origin.x, goal.y - origin.y) > 96

  return (
    <svg aria-hidden="true" className="physical-scene__layer physical-route__labels">
      <text x={origin.x} y={origin.y + 18}>起点</text>
      <text x={goal.x} y={goal.y + 18}>终点</text>
      {spaced && <text className="physical-route__distance" x={mid[0]} y={mid[1] - 10}>
        {planarSpacing(task)} mm
      </text>}
    </svg>
  )
}
