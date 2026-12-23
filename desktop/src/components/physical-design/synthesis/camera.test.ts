import { describe, expect, it } from 'vitest'
import { DEFAULT_VIEW, DETAIL_VIEW, visibleFaces, zoomAt } from '../scene-projection'
import type { Vec3 } from '../types'
import { makeChainRun } from './fixtures.test-support'
import { axisNames } from './types'
import { chainBounds, chainCamera } from './camera'
import { chainParts } from './parts'

function series() {
  const run = makeChainRun('pivot')
  const task = run.result.task
  const attempt = run.result.attempts[0]!
  const trace = run.traces[0]!
  attempt.assembly = { ...attempt.assembly, links_mm: [53, 61, 56], stroke_mm: 100 }
  trace.axes = axisNames(attempt.assembly)
  for (const [i, f] of trace.frames.entries()) {
    const angle = i * Math.PI / 10
    f.joints_si = [angle, 0, 0, 0.08, -angle, 0.06, 0.02, 0.02]
    f.tcp_mm = [250 * Math.cos(angle), -150 + 250 * Math.sin(angle), 60]
    f.encoder_mm = [...f.tcp_mm]
  }
  return { task, trace, attempt, bounds: chainBounds(task, attempt, trace) }
}

describe('recording-wide framing', () => {
  it('keeps the jaws apart on screen when transport runs diagonally', () => {
    const { task, trace, attempt } = series()
    const bounds = chainBounds({ ...task, target_mm: [10, -60] }, attempt, trace)
    const size = { width: 320, height: 366 }
    expect(Math.abs(chainCamera(bounds, size, DEFAULT_VIEW).right[0])).toBeGreaterThan(0.7)
    expect(Math.abs(chainCamera(bounds, size, DETAIL_VIEW).right[0])).toBeGreaterThan(0.95)
  })

  it('encloses intermediate poses even when both endpoints coincide', () => {
    const { task, trace, attempt, bounds } = series()
    for (const [width, height] of [[300, 260], [880, 430]] as const) {
      for (const turn of [-1.2, 0, 1.4]) {
        const camera = chainCamera(bounds, { width, height }, { ...DEFAULT_VIEW, turn })
        for (const index of [0, 5, 10, 15, 20]) {
          const faces = visibleFaces(chainParts(task, attempt, trace, index), camera)
          const points = faces.flatMap(f => f.points.split(' ').map(p => p.split(',').map(Number)))
          expect(points.length).toBeGreaterThan(0)
          expect(points.every(([x, y]) => x! >= 0 && y! >= 0 && x! <= width && y! <= height)).toBe(true)
        }
      }
    }
  })

  it('reuses bounds across scrubs and restores exactly the same camera after a zoom', () => {
    const { task, trace, attempt, bounds } = series()
    expect(chainBounds(task, attempt, trace)).toBe(bounds)
    const size = { width: 410, height: 360 }
    const normal = chainCamera(bounds, size, DEFAULT_VIEW)
    const pin = normal.project([0, -150, 300])
    const zoom = chainCamera(bounds, size, zoomAt(DEFAULT_VIEW, 2, pin[0] / size.width - 0.5, pin[1] / size.height - 0.5))
    expect(zoom.project([0, -150, 300])[0]).toBeCloseTo(pin[0])
    expect(zoom.project([0, -150, 300])[1]).toBeCloseTo(pin[1])
    expect(chainCamera(bounds, size, DEFAULT_VIEW).project([0, -150, 300])).toEqual(pin)
  })

  it('lands the same world points after rotation and a zoom round trip', () => {
    const { bounds } = series()
    const size = { width: 410, height: 360 }
    const points: Vec3[] = [[0, -150, 300], [250, -150, 60], [-80, 0, 15], [80, 0, 15]]
    const base = chainCamera(bounds, size, DEFAULT_VIEW)
    const landing = points.map(point => base.project(point))
    const turned = chainCamera(bounds, size, { ...DEFAULT_VIEW, turn: 1.1, elevation: 0.9 })
    expect(points.map(point => turned.project(point))).not.toEqual(landing)

    const reset = chainCamera(bounds, size, DEFAULT_VIEW)
    expect(points.map(point => reset.project(point))).toEqual(landing)

    const anchor = [landing[0]![0] / size.width - 0.5, landing[0]![1] / size.height - 0.5]
    const orbit = zoomAt(DEFAULT_VIEW, 2, anchor[0], anchor[1])
    const zoomed = chainCamera(bounds, size, orbit)
    expect(zoomed.project(points[0]!)[0]).toBeCloseTo(landing[0]![0], 6)
    expect(zoomed.project(points[0]!)[1]).toBeCloseTo(landing[0]![1], 6)
    expect(chainCamera(bounds, size, zoomAt(orbit, 0.5)).project(points[0]!)).toEqual(landing[0])
  })

  it('keeps the base, storey height, last bar and tray inside a narrow panel', () => {
    const { task, trace, attempt, bounds } = series()
    const size = { width: 300, height: 260 }
    const names = ['bed', 'post', 'bar_2', 'rim-x1', 'rim-y1']
    for (const turn of [-1.2, 0, 1.4]) {
      const camera = chainCamera(bounds, size, { ...DEFAULT_VIEW, turn })
      for (const index of [0, 5, 10, 15, 20]) {
        const parts = chainParts(task, attempt, trace, index)
        for (const name of names) {
          const part = parts.find(candidate => candidate.id === name)
          expect(part).toBeTruthy()
          const points = visibleFaces([part!], camera).flatMap(face =>
            face.points.split(' ').map(pair => pair.split(',').map(Number)))
          expect(points.length).toBeGreaterThan(0)
          expect(points.every(([x, y]) =>
            x! >= 0 && y! >= 0 && x! <= size.width && y! <= size.height)).toBe(true)
        }
      }
    }
  })

  it('keeps a zero viewport finite while the view waits for layout', () => {
    const { bounds } = series()
    const camera = chainCamera(bounds, { width: 0, height: 0 }, DEFAULT_VIEW)
    expect(camera.scale).toBe(0)
    const [x, y] = camera.project([0, -150, 300])
    expect(Number.isFinite(x) && Number.isFinite(y)).toBe(true)
  })

  it('uses a separate, fixed detail frame and refuses an empty capture', () => {
    const run = makeChainRun('pivot')
    const a = run.result.attempts[0]!
    const t = run.traces[0]!
    for (const f of t.frames) f.joints_si = [0, 0, 0.06, 0.02, 0.02]
    const bounds = chainBounds(run.result.task, a, t)
    const size = { width: 620, height: 270 }
    expect(chainCamera(bounds, size, DETAIL_VIEW).scale).toBeGreaterThan(chainCamera(bounds, size, DEFAULT_VIEW).scale)
    expect(() => chainBounds(run.result.task, a, { ...t, frames: [] })).toThrow()
    expect(() => chainBounds(run.result.task, a, { ...t, id: 'other' })).toThrow(RangeError)
  })
})
