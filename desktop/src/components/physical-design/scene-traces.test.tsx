import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { BodyScene } from './BodyScene'
import { sceneParts } from './scene-geometry'
import { projectTrace, traceSample } from './scene-trace'
import { cameraFor, DEFAULT_VIEW } from './scene-projection'
import type { Body, Frame, Task } from './types'

afterEach(cleanup)

// MuJoCo 3.3.7, body_loop.simulate_for_view, first attempt, samples 178–180.
// world = {offset_mm: [4, -3, 2], friction_scale: 0.22}
const task: Task = {
  size_mm: 30,
  mass_g: 65,
  tray_inner_mm: 90,
  rim_mm: 12,
  hold_ms: 400,
  start_mm: [-80, 0],
  target_mm: [80, 0],
}
const body: Body = {
  axes: 'xz',
  span_mm: 220,
  opening_mm: 42,
  grip_force_n: 1,
  pad_friction: 1.1,
  rail_y_mm: 3,
}
const frames: readonly Frame[] = [
  {
    t_ms: 1780,
    phase: 'lift',
    tcp_mm: [-80.00193927333987, 0, 38.229607012089936],
    encoder_mm: [-84.00193927333987, 3, 36.229607012089936],
    gap_mm: 29.96928632807666,
    block_mm: [-79.98908804774352, -4.3058278076581917e-10, 14.988547598030245],
    quat_wxyz: [
      0.9999999491554594, -1.6255926220480525e-11, -0.0003188872499800774, -2.2214205757697441e-10,
    ],
    finger_n: [1.2256923958003605, 1.360349898107176],
    touch: true,
  },
  {
    t_ms: 1790,
    phase: 'lift',
    tcp_mm: [-79.99845205691011, 0, 40.23770557650106],
    encoder_mm: [-83.99845205691011, 3, 38.23770557650105],
    gap_mm: 29.95176025206981,
    block_mm: [-79.98952649706136, -3.391407628730229e-10, 14.998731148179274],
    quat_wxyz: [
      0.9999999336189416, -1.7101550906327578e-11, 0.00036436535527033004, -1.022784082324915e-10,
    ],
    finger_n: [0, 0],
    touch: false,
  },
  {
    t_ms: 1800,
    phase: 'lift',
    tcp_mm: [-80.00073594935397, 0, 42.23167259732799],
    encoder_mm: [-84.00073594935397, 3, 40.231672597327986],
    gap_mm: 29.79593861770545,
    block_mm: [-80.0053523872834, -5.546201351772745e-10, 14.988285210617333],
    quat_wxyz: [
      0.9999999880856655, -6.54295459099609e-12, -0.00015436537516454028, -9.857064380681097e-11,
    ],
    finger_n: [0, 0],
    touch: false,
  },
]
const at = (index: number) => ({ task, body, frames, index, frame: frames[index]! })
const toggle = () => screen.getByRole('button', { name: '运动轨迹' })

// Same run with individual inner-face offsets recorded. Only the right pad is loaded.
const oneSided: Frame = {
  t_ms: 1710,
  phase: 'lift',
  tcp_mm: [-80.00089069693091, 0, 25.007151103843967],
  encoder_mm: [-84.00089069693091, 3, 23.007151103843963],
  gap_mm: 30.004063558003594,
  block_mm: [-79.9903414674002, -9.286088564534386e-10, 14.99586384513251],
  quat_wxyz: [
    0.9999999999542749, 1.2076617446791439e-12, 0.00000956296788905224, 1.0188810583383472e-11,
  ],
  finger_n: [0, 1.102196983924225],
  touch: true,
  finger_offsets_mm: [-15.011243064751236, 14.992820493252355],
}

function project(history: readonly Frame[], index = history.length - 1) {
  const input = { task, body, frames: history, index, frame: history[index]! }
  return projectTrace(
    traceSample(input)!,
    cameraFor(input, { width: 330, height: 270 }, DEFAULT_VIEW),
  )
}

describe('BodyScene sampled motion', () => {
  it('keeps both pads and their visual attachments on their measured axes relative to TCP', () => {
    const input = { task, body, frame: oneSided }
    const parts = sceneParts(input)
    const left = oneSided.tcp_mm[0] - 15.011243064751236 - 3
    const right = oneSided.tcp_mm[0] + 14.992820493252355 + 3
    const x = (id: string) => parts.find((p) => p.id === id)!.center[0]
    for (const id of ['finger', 'arm', 'slide', 'cuff']) {
      expect(x(id + '-1')).toBeCloseTo(left, 10)
      expect(x(id + '1')).toBeCloseTo(right, 10)
    }
    expect(x('pin-1/1')).toBeCloseTo(left, 10)
    expect(x('groove1/-1')).toBeCloseTo(right, 10)
    expect(x('palm')).toBe(oneSided.tcp_mm[0])
    const raw = sceneParts(input, false)
    expect(raw.find((p) => p.id === 'finger1')!.center[0]).toBeCloseTo(right, 10)
    const legacy = sceneParts(at(0), false)
    expect(legacy.find((p) => p.id === 'finger-1')!.center[0]).toBeCloseTo(
      at(0).frame.tcp_mm[0] - at(0).frame.gap_mm / 2 - 3,
      10,
    )
    expect(project([oneSided]).separation).toBeUndefined()
  })

  it('uses observed geometry even for a tilted block and excludes release and retreat', () => {
    const f = at(1).frame
    const tilted: Frame = { ...f, quat_wxyz: [Math.cos(Math.PI / 8), 0, Math.sin(Math.PI / 8), 0] }
    expect(project([tilted]).separation).toBeUndefined()
    for (const phase of ['approach', 'release', 'retreat']) {
      expect(project([{ ...f, phase }]).separation).toBeUndefined()
    }
    expect(project([{ ...f, phase: 'transfer' }]).separation?.time).toBe(1790)
    expect(project([{ ...f, quat_wxyz: [0, 0, 0, 0] }]).separation).toBeUndefined()
  })

  it('breaks at missing or invalid samples and never reaches forward in time', () => {
    const a = at(0).frame,
      b = at(1).frame,
      c = at(2).frame
    const sparse = new Array<Frame>(3)
    sparse[0] = a
    sparse[2] = c
    const invalid: Frame = { ...b, block_mm: [NaN, 0, 1] }
    for (const history of [sparse, [a, c], [a, invalid, c]]) {
      const trace = project(history)
      for (const path of [trace.tool.d, trace.block.d]) {
        expect(path.match(/M/g)).toHaveLength(2)
        expect(path).not.toMatch(/L|NaN|Infinity/)
      }
      expect(trace.separation?.time).toBe(1800)
    }
    expect(project([c, a]).separation).toBeUndefined()
    expect(project([a, { ...a, t_ms: b.t_ms }]).tool.d).not.toContain('L')
    expect(project([a, b, c], 0)).toEqual(project([a]))
  })

  it('only offers trails for a matching playback, with no paths or new solids by default', () => {
    const { container, rerender } = render(<BodyScene {...at(1)} />)
    expect(toggle().getAttribute('aria-pressed')).toBe('false')
    const solids = container.querySelector('.physical-scene__model:not(canvas)')?.innerHTML
    expect(solids).toBeTruthy()
    expect(screen.queryByRole('img')).toBeNull()
    fireEvent.click(toggle())
    expect(toggle().getAttribute('aria-pressed')).toBe('true')
    expect(container.querySelector('.physical-scene__model:not(canvas)')?.innerHTML).toEqual(solids)
    expect(screen.getByRole('img', { name: /工具中心.*工件/ })).toBeTruthy()
    for (const props of [
      { frame: null },
      { body: null },
      { frames: [] },
      { index: -1 },
      { index: 0 },
    ]) {
      rerender(<BodyScene {...at(1)} {...props} />)
      expect(screen.queryByRole('button', { name: '运动轨迹' })).toBeNull()
      expect(screen.queryByRole('img')).toBeNull()
    }
  })

  it('reveals the first sampled clearance on lift and removes the future on rewind', () => {
    const { container, rerender } = render(<BodyScene {...at(0)} />)
    fireEvent.click(toggle())
    expect(screen.queryByText(/分离/)).toBeNull()
    expect(screen.getByText(/中心距 23\.2 mm/)).toBeTruthy()
    rerender(<BodyScene {...at(2)} />)
    expect(screen.getByText(/分离 1\.79 s/)).toBeTruthy()
    const tool = () => container.querySelector('circle[data-trace="tcp"]')!
    const expected = cameraFor(at(2), { width: 680, height: 295 }, DEFAULT_VIEW).project(
      at(2).frame.tcp_mm,
    )
    expect(Number(tool().getAttribute('cx'))).toBeCloseTo(expected[0])
    expect(Number(tool().getAttribute('cy'))).toBeCloseTo(expected[1])
    const before = tool().getAttribute('cx')
    const view = screen.getByRole('group', { name: /仿真视图/ })
    fireEvent.keyDown(view, { key: 'ArrowLeft' })
    expect(tool().getAttribute('cx')).not.toBe(before)
    fireEvent.keyDown(view, { key: 'Home' })
    expect(tool().getAttribute('cx')).toBe(before)
    rerender(<BodyScene {...at(0)} />)
    expect(screen.queryByText(/分离/)).toBeNull()
    fireEvent.click(toggle())
    expect(screen.queryByRole('img')).toBeNull()
    expect(container.querySelector('circle[data-trace]')).toBeNull()
  })
})
