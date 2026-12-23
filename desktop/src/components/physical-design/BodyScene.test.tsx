import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BodyScene } from './BodyScene'
import { sceneParts } from './scene-geometry'
import { cameraFor, DEFAULT_VIEW, visibleFaces, zoomAt } from './scene-projection'
import { DEFAULT_EXPERIMENT, type Body, type Frame, type Task } from './types'

afterEach(cleanup)

const { task } = DEFAULT_EXPERIMENT
const body: Body = {
  axes: 'xz',
  span_mm: 220,
  opening_mm: 42,
  grip_force_n: 6,
  pad_friction: 1.1,
  rail_y_mm: 3,
}
const frame: Frame = {
  t_ms: 2100,
  phase: 'lift',
  tcp_mm: [7, 0, 65],
  gap_mm: 31,
  block_mm: [8, 1, 62],
  quat_wxyz: [0.8, 0, 0.6, 0],
  finger_n: [5, 4],
  touch: true,
}

describe('BodyScene', () => {
  it('uses the actual task dimensions and withholds hardware until a design is present', () => {
    const layout = { ...task, size_mm: 36, tray_inner_mm: 74, rim_mm: 28 }
    for (const props of [
      { body: null, frame: null },
      { body: null, frame },
    ]) {
      const parts = sceneParts({ task: layout, ...props })
      expect(parts.some((p) => p.id === 'palm')).toBe(false)
      expect(parts.find((p) => p.id === 'block')?.center).toEqual([-80, 0, 18])
      expect(parts.find((p) => p.id === 'rim-x-1')).toMatchObject({
        size: [4, 82, 28],
        center: [41, 0, 14],
      })
    }
  })

  it('shows the nominal open assembly at its MJCF home when there is a design but no trace', () => {
    const parts = sceneParts({ task, body, frame: null })
    expect(parts.find((p) => p.id === 'x_slide')?.center).toEqual([0, 3, 395])
    expect(parts.some((p) => p.id === 'y_slide')).toBe(false)
    expect(parts.find((p) => p.id === 'lift')?.center).toEqual([0, 3, 258])
    expect(parts.find((p) => p.id === 'finger1')?.center).toEqual([24, 3, 140])
    expect(parts.find((p) => p.id === 'block')?.center).toEqual([-80, 0, 15])
  })

  it('uses the encoder for nested XYZ slides and keeps the reference bridge stationary', () => {
    const design: Body = { ...body, axes: 'xyz', rail_y_mm: 0, span_mm: 320 }
    const parts = sceneParts({ task, body: design, frame: { ...frame, encoder_mm: [3, 5, 64] } })
    expect(parts.find((p) => p.id === 'x_slide')?.center).toEqual([3, 0, 395])
    expect(parts.find((p) => p.id === 'y_slide')?.center).toEqual([3, 5, 375])
    expect(parts.find((p) => p.id === 'bridge')).toMatchObject({
      reference: true,
      center: [0, 0, 420],
    })
    expect(parts.find((p) => p.id === 'y-guide')?.center).toEqual([3, 0, 385])
  })

  it('can remove all reference parts without moving a single solver body', () => {
    const input = { task, body, frame }
    const raw = sceneParts(input, false)
    expect(raw).toEqual(sceneParts(input).filter((p) => !p.reference))
    expect(raw.map((p) => p.id)).toEqual([
      'block',
      'rim-x-1',
      'rim-y-1',
      'rim-x1',
      'rim-y1',
      'x_slide',
      'lift',
      'palm',
      'finger-1',
      'finger1',
    ])
  })

  it('frames the complete bridge and supports at rail and expanded sizes', () => {
    for (const [width, height] of [
      [345, 130],
      [330, 277],
      [480, 350],
      [940, 460],
    ] as const) {
      const input = { task, body, frame: null }
      const camera = cameraFor(input, { width, height }, DEFAULT_VIEW)
      const vertices = visibleFaces(sceneParts(input), camera).flatMap((face) =>
        face.points.split(' ').map((pair) => pair.split(',').map(Number)),
      )
      const xs = vertices.map((p) => p[0]!),
        ys = vertices.map((p) => p[1]!)
      expect(Math.min(...xs)).toBeGreaterThan(0)
      expect(Math.max(...xs)).toBeLessThan(width)
      // These are the canvas bounds inside the label and controls, not the panel.
      expect(Math.min(...ys)).toBeGreaterThan(0)
      expect(Math.max(...ys)).toBeLessThan(height)
    }
  })

  it('keeps the free cube independent from the tool and converts the quaternion once', () => {
    const parts = sceneParts({ task, body, frame })
    expect(parts.find((p) => p.id === 'block')).toMatchObject({
      center: frame.block_mm,
      rotation: [0, 0.6, 0, 0.8],
    })
    expect(parts.find((p) => p.id === 'palm')).toMatchObject({
      center: [7, 0, 116],
      size: [66, 20, 12],
    })
    expect(parts.find((p) => p.id === 'finger-1')?.center).toEqual([-11.5, 0, 65])
    expect(parts.find((p) => p.id === 'finger1')?.center).toEqual([25.5, 0, 65])
  })

  it('separates carriage motion from a displaced tool and keeps XZ on its installed Y', () => {
    const fixed = sceneParts({ task, body, frame })
    expect(fixed.find((p) => p.id === 'lift')?.center).toEqual([7, 3, 183])
    const parts = sceneParts({
      task,
      body: { ...body, axes: 'xyz', rail_y_mm: 0 },
      frame: { ...frame, encoder_mm: [3, 5, 64] },
    })
    expect(parts.find((p) => p.id === 'lift')?.center).toEqual([3, 5, 182])
    expect(parts.find((p) => p.id === 'palm')?.center).toEqual([7, 0, 116])
  })

  it('fits negative, Y-dominant and long diagonal task layouts on a narrow viewport', () => {
    for (const [x, y] of [
      [-980, -990],
      [990, -990],
      [-980, 995],
    ] as const) {
      const layout: Task = { ...task, start_mm: [-975, -931], target_mm: [x, y] }
      const input = { task: layout, body: null, frame: null }
      const camera = cameraFor(input, { width: 318, height: 190 }, DEFAULT_VIEW)
      for (const face of visibleFaces(sceneParts(input), camera)) {
        for (const point of face.points.split(' ')) {
          const [u, v] = point.split(',').map(Number)
          expect(u).toBeGreaterThan(0)
          expect(u).toBeLessThan(318)
          expect(v).toBeGreaterThan(0)
          expect(v).toBeLessThan(190)
        }
      }
    }
  })

  it('keeps the physical point under the pointer when zooming in', () => {
    const input = { task, body, frame }
    const size = { width: 345, height: 130 }
    const first = cameraFor(input, size, DEFAULT_VIEW).project(frame.tcp_mm)
    const orbit = zoomAt(DEFAULT_VIEW, 1.3, first[0] / size.width - 0.5, first[1] / size.height - 0.5)
    const next = cameraFor(input, size, orbit).project(frame.tcp_mm)
    expect(next[0]).toBeCloseTo(first[0], 6)
    expect(next[1]).toBeCloseTo(first[1], 6)
    expect(zoomAt(orbit, 1 / 1.3)).toEqual(DEFAULT_VIEW)
  })

  it('paints the near fasteners over their housing and hides the far ones after rotation', () => {
    const input = { task, body, frame }
    const parts = sceneParts(input)
    for (const turn of [0, Math.PI]) {
      const camera = cameraFor(input, { width: 680, height: 295 }, { ...DEFAULT_VIEW, turn })
      const faces = visibleFaces(parts, camera)
      const face = turn ? 1 : -1
      const front = faces.findIndex((f) => f.part.id === 'palm' && f.index === (turn ? 3 : 2))
      // At this elevation the far screws project onto the top, not the front.
      const top = faces.findIndex((f) => f.part.id === 'palm' && f.index === 5)
      expect(front).toBeGreaterThan(-1)
      for (const sign of [-1, 1]) {
        const index = (y: number) => faces.findIndex((f) => f.part.id === 'bolt' + sign + '/' + y)
        expect(index(face)).toBeGreaterThan(front)
        expect(index(-face)).toBeGreaterThan(-1)
        expect(index(-face)).toBeLessThan(top)
      }
    }
  })

  it.each(['code', 'work'])('keeps orbit controls usable without WebGL in %s', (mode) => {
    const { rerender } = render(
      <div data-mode={mode}>
        <BodyScene task={task} body={body} frame={frame} />
      </div>,
    )
    const view = screen.getByRole('group', { name: /仿真视图/ })
    const shape = () => view.querySelector('[data-part="block"]')?.getAttribute('points')
    const start = shape()
    expect(start).toBeTruthy()
    fireEvent.keyDown(view, { key: 'ArrowRight' })
    expect(shape()).not.toBe(start)
    fireEvent.click(screen.getByRole('button', { name: '复位视角' }))
    expect(shape()).toBe(start)
    fireEvent.click(screen.getByRole('button', { name: '夹爪与工件' }))
    expect(shape()).not.toBe(start)
    fireEvent.click(screen.getByRole('button', { name: /参考结构/ }))
    expect(view.querySelector('[data-part="bridge"]')).toBeNull()
    expect(view.querySelector('[data-part="x_slide"]')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '全机' }))
    expect(shape()).toBe(start)
    fireEvent.wheel(view, { deltaY: -120 })
    expect(shape()).not.toBe(start)
    rerender(
      <div data-mode={mode}>
        <BodyScene task={task} body={null} frame={null} />
      </div>,
    )
    expect(view.querySelector('[data-part="palm"]')).toBeNull()
    expect(view.querySelector('[data-part="block"]')).toBeTruthy()
  })

  it('remembers each view and resets only the current one', () => {
    render(<BodyScene task={task} body={body} frame={frame} />)
    const view = screen.getByRole('group', { name: /仿真视图/ })
    const shape = () => view.querySelector('[data-part="block"]')?.getAttribute('points')
    const detail = screen.getByRole('button', { name: '夹爪与工件' })
    const whole = screen.getByRole('button', { name: '全机' })
    const initial = shape()
    fireEvent.keyDown(view, { key: 'ArrowRight' })
    const rotated = shape()
    fireEvent.click(detail)
    const close = shape()
    fireEvent.click(screen.getByRole('button', { name: '放大' }))
    const enlarged = shape()
    expect(enlarged).not.toBe(close)
    fireEvent.click(whole)
    expect(shape()).toBe(rotated)
    fireEvent.click(detail)
    expect(shape()).toBe(enlarged)
    fireEvent.keyDown(view, { key: 'Home' })
    expect(detail.getAttribute('aria-pressed')).toBe('true')
    expect(shape()).toBe(close)
    fireEvent.click(whole)
    expect(shape()).toBe(rotated)
    fireEvent.click(screen.getByRole('button', { name: '复位视角' }))
    expect(shape()).toBe(initial)
  })

  it('releases WebGL on context loss, uses the latest frame in SVG and cleans up on remount', async () => {
    const dispose = vi.fn()
    const draw = vi.fn()
    vi.stubGlobal('WebGL2RenderingContext', class {})
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(Object.create(null))
    vi.doMock('./scene-renderer', () => ({ createRenderer: () => ({ draw, dispose }) }))
    try {
      const live = render(<BodyScene task={task} body={body} frame={frame} />)
      await waitFor(() => expect(draw).toHaveBeenCalled())
      const next: Frame = { ...frame, t_ms: 2110, block_mm: [9, 0, 53] }
      live.rerender(<BodyScene task={task} body={body} frame={next} />)
      expect(draw).toHaveBeenLastCalledWith(
        expect.arrayContaining([expect.objectContaining({ id: 'block', center: next.block_mm })]),
        expect.anything(),
      )
      const canvas = live.container.querySelector('canvas')!
      expect(canvas.hidden).toBe(false)
      fireEvent(canvas, new Event('webglcontextlost'))
      expect(canvas.hidden).toBe(true)
      expect(live.container.querySelector('[data-part="block"]')).toBeTruthy()
      live.unmount()
      expect(dispose).toHaveBeenCalledTimes(1)
      const fresh = render(<BodyScene task={task} body={null} frame={null} />)
      await waitFor(() => expect(fresh.container.querySelector('canvas')?.hidden).toBe(false))
      fresh.unmount()
      expect(dispose).toHaveBeenCalledTimes(2)
    } finally {
      vi.doUnmock('./scene-renderer')
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
    }
  })
})
