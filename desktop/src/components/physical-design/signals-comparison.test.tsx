import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SimulationSignals } from './SimulationSignals'
import { alignSignals } from './signals-comparison'
import { signalTraces } from './signals-data'
import type { Frame } from './types'

afterEach(cleanup)

function frame(t_ms: number, z: number, left = 0, right = 0): Frame {
  return {
    t_ms, phase: 'lift', tcp_mm: [0, 0, z + 1], block_mm: [0, 0, z],
    finger_n: [left, right], gap_mm: 30, quat_wxyz: [1, 0, 0, 0], touch: left + right > 0,
  }
}

const current = [frame(0, 15), frame(10, 20, 2, 3), frame(20, 22, 1, 5), frame(30, 23)]
const prior = [frame(10, 15, 1, 4), frame(20, 16, 3, 2)]

function toggle() {
  return screen.getByRole('switch', { name: '对比前一次' })
}

describe.each(['code', 'work'])('signal comparison in %s', mode => {
  it('aligns by time, shows current minus previous and never seeks on enable', () => {
    const seek = vi.fn()
    const show = (index: number) => (
      <div data-mode={mode}>
        <SimulationSignals frames={current} index={index} onSeek={seek}
          compareFrames={prior} compareLabel="第 1 次" />
      </div>
    )
    const view = render(show(1))
    expect(toggle()).not.toBeChecked()
    expect(screen.queryByText('+5.0 mm')).toBeNull()
    fireEvent.click(toggle())
    expect(toggle()).toBeChecked()
    expect(screen.getByText('第 1 次')).toBeVisible()
    expect(screen.getByText('20.0 mm')).toBeVisible()
    expect(screen.getAllByText('+5.0 mm')).toHaveLength(2)
    expect(screen.getByText('+1.000 N')).toBeVisible()
    expect(screen.getByText('−1.000 N')).toBeVisible()
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuetext', expect.stringContaining('15.0 mm'))
    view.rerender(show(3))
    expect(screen.getByText('无同刻记录')).toBeVisible()
    expect(screen.queryByText('−1.000 N')).toBeNull()
    fireEvent.click(toggle())
    expect(screen.queryByText('无同刻记录')).toBeNull()
    expect(seek).not.toHaveBeenCalled()
  })

  it('seeks the previous peak through the index of the current trial', () => {
    const seek = vi.fn()
    render(<SimulationSignals frames={current} index={0} onSeek={seek} compareFrames={prior} />)
    fireEvent.click(toggle())
    fireEvent.click(screen.getByRole('button', { name: /定位前次左指接触力峰值/ }))
    expect(seek).toHaveBeenLastCalledWith(2)
    fireEvent.click(screen.getByRole('button', { name: /定位左指接触力峰值/ }))
    expect(seek).toHaveBeenLastCalledWith(1)
  })
})

it('offers no comparison without independent observations at common times', () => {
  for (const value of [undefined, current, [], [frame(9, 22), frame(21, 23)], [frame(50, 16)]]) {
    const view = render(<SimulationSignals frames={current} index={0} compareFrames={value} onSeek={vi.fn()} />)
    expect(screen.queryByRole('switch')).toBeNull()
    view.unmount()
  }
})

it('never relabels a smaller peak when the earlier trial extends past playback', () => {
  const seek = vi.fn()
  const longer = [frame(0, 20), frame(10, 23), frame(20, 29), frame(30, 24), frame(40, 30)]
  render(<SimulationSignals frames={current} index={1} compareFrames={longer} onSeek={seek} />)
  fireEvent.click(toggle())
  expect(screen.getByText(/前次 0.00–0.04 s.*同刻 4 帧/)).toBeVisible()
  const unreachable = screen.getByRole('button', { name: /定位前次工件中心 Z峰值/ })
  expect(unreachable).toHaveAccessibleName(/30.0 mm.*0.04 秒.*无法定位/)
  expect(unreachable).toBeDisabled()
  fireEvent.click(unreachable)
  expect(seek).not.toHaveBeenCalled()
})

it('uses the first reachable unrounded tie with no automatic jump or stale selection', () => {
  const seek = vi.fn()
  const samples = [frame(5, 15, 3.0002), frame(10, 16, 3.0001), frame(20, 17, 3.0002), frame(30, 18, 3.0002)]
  const show = (previous: Frame[]) => (
    <SimulationSignals frames={current} index={1} onSeek={seek} compareFrames={previous} />
  )
  const view = render(show(samples))
  fireEvent.click(toggle())
  const peak = screen.getByRole('button', { name: /定位前次左指接触力峰值/ })
  expect(peak).toHaveAccessibleName(/0.02 秒.*3 帧并列/)
  fireEvent.click(peak)
  expect(seek.mock.calls).toEqual([[2]])
  view.rerender(show(prior))
  expect(toggle()).not.toBeChecked()
  expect(screen.queryByRole('button', { name: /定位前次左指接触力峰值/ })).toBeNull()
  expect(seek).toHaveBeenCalledTimes(1)
})

it('omits duplicated or corrupt earlier observations and keeps holes in the trace', () => {
  const noisy = [
    frame(0, 15), frame(10, 40), frame(10, 17), frame(20, Number.NaN, 99), frame(30, 19),
  ]
  const comparison = alignSignals(current, noisy)
  expect(comparison?.samples).toEqual([noisy[0], undefined, undefined, noisy[4]])
  expect(comparison?.matched).toBe(2)
  const traces = signalTraces(current, comparison)
  expect(traces[0]!.previous!.path).toMatch(/^M[^ML]+M[^ML]+$/)
  expect(traces[0]!.previous!.points).toContain('h0')
  expect(traces[2]!.max).toEqual(traces[3]!.max)
  expect(traces[2]!.max).toBeLessThan(99)
  expect(alignSignals(current, [frame(0, 15, Infinity)])).toBeUndefined()
  expect(alignSignals(current, [frame(0, 15), frame(0, 14)])).toBeUndefined()
})

it('leaves a gap when both recorders lack an interval, with a common finger scale', () => {
  const values = [frame(0, 15), frame(10, 20), frame(90, 18), frame(100, 17)]
  const samples = [frame(0, 15), frame(10, 22, 1, 13), frame(90, 18), frame(100, 16)]
  const traces = signalTraces(values, alignSignals(values, samples))
  for (const trace of traces) {
    expect(trace.path.match(/M/g)).toHaveLength(2)
    expect(trace.area.match(/Z/g)).toHaveLength(2)
    expect(trace.previous!.path.match(/M/g)).toHaveLength(2)
    expect(trace.previous!.path).toContain('M900.000')
  }
  expect(traces[2]!.max).toBeGreaterThanOrEqual(13)
  expect(traces[2]!.max).toBe(traces[3]!.max)
})

it('labels different phases at the same timestamp without shifting either trial', () => {
  const seek = vi.fn()
  const shifted = [{ ...prior[0]!, phase: 'close' }, prior[1]!]
  render(<SimulationSignals frames={current} index={1} compareFrames={shifted} onSeek={seek} />)
  fireEvent.click(toggle())
  expect(screen.getByText('本次抬升')).toBeVisible()
  expect(screen.getByText('前次合拢')).toBeVisible()
  expect(screen.getByRole('slider')).toHaveAttribute('aria-valuetext', expect.stringContaining('本次抬升，前次合拢'))
  expect(screen.getByRole('slider')).toHaveAttribute('aria-valuenow', '10')
  expect(seek).not.toHaveBeenCalled()
})
