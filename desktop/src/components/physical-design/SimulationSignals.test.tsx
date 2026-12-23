import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SimulationSignals } from './SimulationSignals'
import { fraction, nearestFrame, signalTraces } from './signals-data'
import type { Frame } from './types'

afterEach(cleanup)

function frame(t_ms: number, height: number, left: number, right: number): Frame {
  return {
    t_ms, phase: 'lift', tcp_mm: [0, 0, height + 2], block_mm: [0, 0, height],
    finger_n: [left, right], gap_mm: 30, quat_wxyz: [1, 0, 0, 0], touch: left + right > 0,
  }
}

const frames = [frame(100, 15, 0, 0), frame(110, 19.5, 1.234, 0.86), frame(200, 23, 0, 0)]

describe.each(['code', 'work'])('SimulationSignals in %s', mode => {
  it('uses the supplied frame for all readings and keeps playback with the caller', () => {
    const seek = vi.fn()
    const ui = (index: number) => (
      <div data-mode={mode}><SimulationSignals frames={frames} index={index} onSeek={seek} /></div>
    )
    const view = render(ui(1))
    const plot = screen.getByRole('slider', { name: '仿真信号时间' })
    expect(plot).toHaveAttribute('aria-valuenow', '110')
    expect(plot).toHaveAccessibleDescription(/方向键/)
    expect(screen.getByText('19.5 mm')).toBeVisible()
    expect(screen.getByText('21.5 mm')).toBeVisible()
    expect(screen.getByText('1.234 N')).toBeVisible()
    expect(screen.getByText('0.860 N')).toBeVisible()
    fireEvent.keyDown(plot, { key: 'ArrowRight' })
    expect(seek).toHaveBeenLastCalledWith(2)
    expect(plot).toHaveAttribute('aria-valuenow', '110')
    view.rerender(ui(2))
    expect(plot).toHaveAttribute('aria-valuenow', '200')
    expect(screen.getAllByText('0.000 N')).toHaveLength(2)
  })

  it('seeks each channel’s actual maximum only on request, taking the first equal sample', () => {
    const seek = vi.fn()
    const samples = [
      frame(0, 15, 0, 0), frame(60, 24, 4.0001, 0.9),
      frame(110, 25, 4.0002, 0.4), frame(350, 25, 2, 0.9),
    ]
    samples[0]!.tcp_mm[2] = 120
    const view = render(
      <div data-mode={mode}><SimulationSignals frames={samples} index={3} onSeek={seek} /></div>,
    )
    const z = screen.getByRole('button', { name: /工件中心 Z.*峰值/ })
    expect(z).toHaveAccessibleName(/0.11.*首次/)
    expect(seek).not.toHaveBeenCalled()
    fireEvent.click(z)
    fireEvent.click(screen.getByRole('button', { name: /夹爪中心 Z.*峰值/ }))
    fireEvent.click(screen.getByRole('button', { name: /左指接触力.*峰值/ }))
    fireEvent.click(screen.getByRole('button', { name: /右指接触力.*峰值/ }))
    expect(seek.mock.calls).toEqual([[2], [0], [2], [1]])
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuenow', '350')
    view.rerender(<div data-mode={mode}><SimulationSignals frames={frames} index={0} onSeek={seek} /></div>)
    expect(seek).toHaveBeenCalledTimes(4)
    fireEvent.click(screen.getByRole('button', { name: /左指接触力.*峰值/ }))
    expect(seek).toHaveBeenLastCalledWith(1)
  })
})

it('explains a flat trace and never seeks when there is just one frame', () => {
  const seek = vi.fn()
  const flat = [frame(0, 15, 0, 0), frame(10, 15, 0, 0)]
  const view = render(<SimulationSignals frames={flat} index={1} onSeek={seek} />)
  const left = screen.getByRole('button', { name: /左指接触力.*峰值/ })
  expect(left).toHaveAccessibleName(/全程相同/)
  fireEvent.click(left)
  expect(seek.mock.calls).toEqual([[0]])
  view.rerender(<SimulationSignals frames={flat.slice(0, 1)} index={0} onSeek={seek} />)
  const single = screen.getByRole('button', { name: /左指接触力.*峰值/ })
  expect(single).toBeDisabled()
  fireEvent.click(single)
  expect(seek.mock.calls).toEqual([[0]])
})

it('seeks the nearest recorded time and ignores motion without pointer capture', () => {
  const seek = vi.fn()
  render(<SimulationSignals frames={frames} index={0} onSeek={seek} />)
  const plot = screen.getByRole('slider')
  let captured = false
  Object.assign(plot, {
    getBoundingClientRect: () => ({ left: 20, width: 200 }),
    setPointerCapture: () => { captured = true },
    hasPointerCapture: () => captured,
  })
  const pointer = (type: string, clientX: number, button = 0) => {
    fireEvent(plot, new MouseEvent(type, { clientX, button, bubbles: true }))
  }
  pointer('pointermove', 0)
  pointer('pointerdown', 10, 2)
  expect(seek).not.toHaveBeenCalled()
  pointer('pointerdown', 40)
  expect(seek).toHaveBeenLastCalledWith(1)
  expect(plot).toHaveFocus()
  pointer('pointermove', 144)
  expect(seek).toHaveBeenLastCalledWith(2)
  pointer('pointermove', 250)
  expect(seek).toHaveBeenLastCalledWith(2)
  pointer('pointermove', 2)
  expect(seek).toHaveBeenLastCalledWith(0)
  captured = false
  pointer('pointermove', 140)
  expect(seek).toHaveBeenCalledTimes(4)
})

it('clamps keyboard navigation and does not intercept unrelated shortcuts', () => {
  const seek = vi.fn()
  render(<SimulationSignals frames={frames} index={0} onSeek={seek} />)
  const plot = screen.getByRole('slider')
  for (const key of ['ArrowLeft', 'End', 'ArrowUp', 'Home', 'Escape']) fireEvent.keyDown(plot, { key })
  fireEvent.keyDown(plot, { key: 'ArrowRight', ctrlKey: true })
  expect(seek.mock.calls).toEqual([[0], [2], [1], [0]])
})

it('shows neither fictitious data nor a working seek control for missing or isolated frames', () => {
  const seek = vi.fn()
  const view = render(<SimulationSignals frames={[]} index={0} onSeek={seek} />)
  expect(screen.queryByRole('slider')).toBeNull()
  const single = [frame(120, 15, 0, 0)]
  view.rerender(<SimulationSignals frames={single} index={0} onSeek={seek} />)
  const plot = screen.getByRole('slider')
  expect(plot).toHaveAttribute('aria-disabled', 'true')
  expect(plot).toHaveAttribute('aria-valuenow', '120')
  expect(screen.getByText('15.0 mm')).toBeVisible()
  fireEvent.keyDown(plot, { key: 'ArrowRight' })
  expect(seek).not.toHaveBeenCalled()
  view.rerender(<SimulationSignals frames={single} index={1} onSeek={seek} />)
  expect(screen.queryByRole('slider')).toBeNull()
})

it('preserves individual force spikes, plots time proportionally and uses one scale for both fingers', () => {
  const signals = signalTraces(frames)
  const left = signals[2]!
  const right = signals[3]!
  expect(left.max).toEqual(right.max)
  expect(left.path).toContain('L100.000 ')
  expect(left.y(frames[1]!)).toBeLessThan(right.y(frames[1]!))
  expect(left.y(frames[0]!)).toBe(left.y(frames[2]!))
  expect(fraction(frames, 1)).toBeCloseTo(0.1)
  expect(nearestFrame(frames, 0.55)).toBe(1)
  expect(nearestFrame(frames, 0.56)).toBe(2)
})

it('refreshes both actual finger loads and the height trace when changing attempts at 2.41 s', () => {
  // MuJoCo 3.3.7, (-80, 0) to (80, 0), offset (4, -3, 2), friction scale 0.22.
  const failed: Frame = {
    t_ms: 2410, phase: 'transfer', tcp_mm: [-22.641326798621133, 0, 60.149999999999984],
    block_mm: [-80.00072270562487, -7.511760022290497e-10, 14.998383134684376],
    quat_wxyz: [1, 3.1506428207674576e-18, -2.516344005487449e-15, -9.856719682317531e-11],
    gap_mm: 29.8, finger_n: [0, 0], touch: false,
  }
  const passed: Frame = {
    t_ms: 2410, phase: 'transfer', tcp_mm: [-22.64239217033294, 0, 60.123431249999996],
    block_mm: [-22.644787998319423, 3.503695786588595e-18, 60.11809841029804],
    quat_wxyz: [1, -4.2397691838786715e-18, 9.189138423905948e-10, -3.305419271414612e-18],
    gap_mm: 29.94804001736516, finger_n: [5.7518810877088935, 5.728519085794288], touch: true,
  }
  const seek = vi.fn()
  const view = render(<SimulationSignals frames={[failed]} index={0} onSeek={seek} />)
  expect(screen.getByText('15.0 mm')).toBeVisible()
  expect(screen.getAllByText('0.000 N')).toHaveLength(2)
  view.rerender(<SimulationSignals frames={[passed]} index={0} onSeek={seek} />)
  expect(screen.queryByText('15.0 mm')).toBeNull()
  expect(screen.getAllByText('60.1 mm')).toHaveLength(2)
  expect(screen.getByText('5.752 N')).toBeVisible()
  expect(screen.getByText('5.729 N')).toBeVisible()
  view.rerender(<SimulationSignals frames={[passed]} compareFrames={[failed]} index={0} onSeek={seek} />)
  fireEvent.click(screen.getByRole('switch', { name: '对比前一次' }))
  expect(screen.getByText('+45.1 mm')).toBeVisible()
  expect(screen.getByText('0.0 mm')).toBeVisible()
  expect(screen.getByText('+5.752 N')).toBeVisible()
  expect(screen.getByText('+5.729 N')).toBeVisible()
  expect(screen.getByRole('slider')).toHaveAccessibleName('仿真信号时间')
  expect(seek).not.toHaveBeenCalled()
})
