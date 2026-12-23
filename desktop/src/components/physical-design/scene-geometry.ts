import type { Body, Frame, Task, Vec3 } from './types'
import { referenceFrame } from './scene-framework'

export const PAD_HEIGHT_MM = 20
const PAD_WIDTH_MM = 6

export interface SceneInput {
  task: Task
  body: Body | null
  frame: Frame | null
}

export type Finish =
  'blue' | 'green' | 'steel' | 'alloy' | 'rubber' | 'graphite' | 'slate' | 'plate' | 'index'

export interface Part {
  id: string
  center: Vec3
  size: Vec3
  finish: Finish
  round?: boolean
  reference?: boolean
  rotation?: [number, number, number, number]
}

// The free block and tray share one world in the gantry and synthesized models.
export function workpieceParts(task: Task, pose: Frame | null): Part[] {
  const [tx, ty] = task.target_mm
  const { tray_inner_mm: inner, rim_mm: h, size_mm: side } = task
  const [w, x, y, z] = pose?.quat_wxyz ?? [1, 0, 0, 0]
  const parts: Part[] = [
    {
      id: 'block',
      center: pose?.block_mm ?? [...task.start_mm, side / 2],
      rotation: [x, y, z, w],
      size: [side, side, side],
      finish: 'blue',
    },
  ]
  const wall = 4
  for (const sign of [-1, 1]) {
    const offset = (sign * (inner + wall)) / 2
    parts.push(
      {
        id: 'rim-x' + sign,
        center: [tx + offset, ty, h / 2],
        size: [wall, inner + 2 * wall, h],
        finish: 'green',
      },
      {
        id: 'rim-y' + sign,
        center: [tx, ty + offset, h / 2],
        size: [inner, wall, h],
        finish: 'green',
      },
    )
  }
  return parts
}

// Full millimetre widths from body_make._scene and _mechanism. The arm links and
// machined details are visual skins only. The pads alone define the measured gap.
export function sceneParts({ task, body, frame }: SceneInput, reference = true): Part[] {
  const pose = body && frame
  const parts = workpieceParts(task, pose)
  if (!body) return parts
  // No frame means a nominal assembly at MJCF home, not a simulated sample.
  const [cx, cy, cz] = pose?.tcp_mm ?? [0, body.rail_y_mm, 140]
  const gap = pose?.gap_mm ?? body.opening_mm
  // body_execute records signed inner faces about the fixed TCP. The pad
  // centres and their guides move together, independently on each side.
  const [left, right] = pose?.finger_offsets_mm ?? [-gap / 2, gap / 2]
  const fingers = [
    { sign: -1, dx: left - PAD_WIDTH_MM / 2 },
    { sign: 1, dx: right + PAD_WIDTH_MM / 2 },
  ]
  const width = body.opening_mm + 24
  function skin(id: string, dx: number, dy: number, dz: number, size: Vec3, finish: Finish) {
    parts.push({ id, center: [cx + dx, cy + dy, cz + dz], size, finish, reference: true })
  }

  const encoder: Vec3 = pose?.encoder_mm ?? [cx, body.axes === 'xz' ? body.rail_y_mm : cy, cz]
  const [lx, ly, lz] = encoder
  parts.push(
    { id: 'x_slide', center: [lx, body.rail_y_mm, 395], size: [36, 28, 12], finish: 'graphite' },
    { id: 'lift', center: [lx, ly, lz + 118], size: [16, 16, 120], finish: 'steel' },
    { id: 'palm', center: [cx, cy, cz + 51], size: [width, 20, 12], finish: 'alloy' },
  )
  if (body.axes === 'xyz') {
    parts.push({ id: 'y_slide', center: [lx, ly, 375], size: [28, 28, 12], finish: 'graphite' })
  }
  for (const { sign: s, dx } of fingers) {
    parts.push({
      id: 'finger' + s,
      center: [cx + dx, cy, cz],
      size: [PAD_WIDTH_MM, 16, PAD_HEIGHT_MM],
      finish: 'rubber',
    })
  }
  if (!reference) return parts
  parts.push(...referenceFrame(task, body, encoder))
  skin('track', 0, 0, 44, [width - 2, 19, 2], 'graphite')
  skin('mount', 0, 0, 58.5, [29, 20, 3], 'graphite')
  skin('collar', lx - cx, ly - cy, 62.5, [22, 20, 5], 'steel')
  for (const { sign: s, dx } of fingers) {
    skin('slot' + s, lx - cx, ly - cy + s * 8, lz - cz + 118, [5, 0.6, 120], 'graphite')
    skin('cap' + s, s * (width / 2 - 3), 0, 51, [6.1, 20.2, 12.2], 'graphite')
    skin('slide' + s, dx, 0, 39, [11, 18, 8], 'graphite')
    skin('arm' + s, dx, 0, 23, [6, 13, 24], 'steel')
    skin('cuff' + s, dx, 0, 11, [6.2, 15.5, 2], 'graphite')
    for (const face of [-1, 1]) {
      const key = s + '/' + face
      skin('groove' + key, dx, face * 6.5, 23, [2, 0.5, 22], 'graphite')
      parts.push(
        {
          id: 'bolt' + key,
          reference: true,
          center: [cx + s * (width / 2 - 11), cy + face * 10, cz + 51],
          size: [4, 0.8, 4],
          finish: 'graphite',
          round: true,
        },
        {
          id: 'pin' + key,
          reference: true,
          center: [cx + dx, cy + face * 9, cz + 39],
          size: [3, 0.8, 3],
          finish: 'alloy',
          round: true,
        },
      )
    }
    skin('recess' + s, 0, s * 10, 51, [18, 0.65, 6], 'graphite')
    skin('inlay' + s, 0, s * 10.4, 51, [9, 0.45, 1.6], 'steel')
  }
  return parts
}
