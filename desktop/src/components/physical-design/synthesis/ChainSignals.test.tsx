// Focused checks for the chain signal chart: original-frame readings, phase
// alignment across attempts, frame-accurate seek, signed peaks and zero range.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChainSignals } from './ChainSignals'
import type { ChainFrame, ChainTrace } from './types'

const axes6 = ['turn_0', 'reach', 'wrist', 'z', 'left', 'right']
const axes5 = ['turn_0', 'wrist', 'z', 'left', 'right']
const axes4 = ['reach', 'z', 'left', 'right']
const axesTurn = ['turn_0', 'z', 'left', 'right']

type Spec = {
  t: number
  phase: string
  actual?: Record<string, number>
  command?: Record<string, number>
  effort?: Record<string, number>
  touch?: boolean
  finger?: [number, number]
  block?: [number, number, number]
  half?: [number, number, number]
}

type RawFrame = {
  t: number
  phase: string
  touch: boolean
  finger: [number, number]
  block: [number, number, number]
  half: [number, number, number]
  joints: number[]
  command: number[]
  effort: number[]
}

function frame(axes: string[], spec: Spec): ChainFrame {
  const actual = spec.actual ?? {}
  const command = spec.command ?? actual
  const effort = spec.effort ?? {}
  return {
    valid: true,
    t_ms: spec.t,
    phase: spec.phase,
    tcp_mm: [0, 0, 0],
    encoder_mm: [0, 0, 0],
    gap_mm: 0,
    block_mm: spec.block ?? [0, 0, 60],
    quat_wxyz: [1, 0, 0, 0],
    finger_n: spec.finger ?? [1, 1],
    finger_offsets_mm: [0, 0],
    touch: spec.touch ?? false,
    half_extent_mm: spec.half ?? [15, 15, 15],
    contact_n: spec.touch ? 2 : 0,
    joints_si: axes.map((axis) => actual[axis] ?? 0),
    command_si: axes.map((axis) => command[axis] ?? 0),
    effort_si: axes.map((axis) => effort[axis] ?? 0),
  }
}

function trace(id: string, axes: string[], specs: Spec[]): ChainTrace {
  return { id, axes, frames: specs.map((spec) => frame(axes, spec)) }
}

function rawTrace(id: string, axes: string[], rows: RawFrame[]): ChainTrace {
  return {
    id,
    axes,
    frames: rows.map((row) => ({
      valid: true,
      t_ms: row.t,
      phase: row.phase,
      tcp_mm: [0, 0, 0],
      encoder_mm: [0, 0, 0],
      gap_mm: 0,
      block_mm: row.block,
      quat_wxyz: [1, 0, 0, 0],
      finger_n: row.finger,
      finger_offsets_mm: [0, 0],
      touch: row.touch,
      half_extent_mm: row.half,
      contact_n: row.touch ? 2 : 0,
      joints_si: row.joints,
      command_si: row.command,
      effort_si: row.effort,
    })),
  }
}

function setup(current: ChainTrace, options: { previous?: ChainTrace; index?: number } = {}) {
  const onSeek = vi.fn()
  const view = render(
    <ChainSignals
      trace={current}
      previous={options.previous}
      index={options.index ?? 0}
      onSeek={onSeek}
    />,
  )
  return { ...view, onSeek }
}

function slider() {
  return screen.getByRole('slider', { name: '关节信号时间' })
}

function series() {
  const rows = document.querySelectorAll('.physical-signals__plots .physical-signals__row')
  return {
    position: rows[0] as HTMLElement,
    effort: rows[1] as HTMLElement,
  }
}

afterEach(cleanup)

describe('ChainSignals readings', () => {
  const fixture = trace('turn', axes6, [
    {
      t: 0,
      phase: 'close',
      actual: { turn_0: 1, reach: 0.1 },
      command: { turn_0: 1, reach: 0.1 },
      effort: { turn_0: -0.2 },
    },
    {
      t: 10,
      phase: 'close',
      actual: { turn_0: 1.1, reach: 0.1 },
      command: { turn_0: 1.15, reach: 0.101 },
      effort: { turn_0: 0.3 },
      touch: true,
      finger: [0.955, 0.955],
    },
    {
      t: 20,
      phase: 'close',
      actual: { turn_0: 1.2, reach: 0.1 },
      command: { turn_0: 1.2, reach: 0.1 },
      effort: { turn_0: -0.4 },
    },
  ])

  it('shows measured, command, grip and block-bottom readings from the original frame', () => {
    setup(fixture, { index: 1 })

    expect(slider()).toHaveAttribute('aria-valuenow', '10')
    const text = slider().getAttribute('aria-valuetext') ?? ''
    expect(text).toContain('1.100 rad')
    expect(text).toContain('指令 1.150 rad')
    expect(text).toContain('力矩 0.300 N·m')
    expect(text).toContain('左指 0.955 N')
    expect(text).toContain('方块底高 45.00 mm')
    expect(screen.getByText('1.100 rad')).toBeInTheDocument()
    expect(screen.getByText(/指令 1\.150 rad/)).toBeInTheDocument()
    expect(screen.getByText('0.300 N·m')).toBeInTheDocument()
    expect(screen.getByText(/左 0\.955 N · 右 0\.955 N/)).toBeInTheDocument()
    expect(screen.getByText(/方块底高 45\.00 mm/)).toBeInTheDocument()
  })

  it('keeps the axis token, command and measured value as separate reading pieces', () => {
    setup(fixture, { index: 1 })

    const position = series().position
    const head = position.querySelector('.physical-signals__reading-head')
    expect(head?.querySelector('.physical-signals__reading-label')).toHaveTextContent('转1')
    expect(head?.querySelector('.physical-signals__command')).toHaveTextContent('指令 1.150 rad')
    expect(position.querySelector('.physical-signals__reading strong')).toHaveTextContent('1.100 rad')
    // The long "第 1 转轴 · 指令 …" label would start with the full axis name.
    expect(head?.textContent).not.toContain('第 1 转轴')
  })

  it('keeps the zero baseline on its own stroke instead of the grid path', () => {
    setup(fixture, { index: 1 })

    const effort = series().effort
    const zero = effort.querySelector('.physical-signals__zero')
    expect(zero?.tagName.toLowerCase()).toBe('path')
    const zeroD = zero?.getAttribute('d')
    expect(zeroD).toMatch(/^M0 [\d.]+H1000$/)
    expect(effort.querySelector('.physical-signals__grid')?.getAttribute('d'))
      .not.toContain(zeroD)
    expect(series().position.querySelector('.physical-signals__zero')).toBeNull()
  })

  it('keeps a negative effort sign when the playhead moves', () => {
    const { rerender, onSeek } = setup(fixture, { index: 1 })
    rerender(<ChainSignals trace={fixture} index={0} onSeek={onSeek} />)

    expect(screen.getByText('-0.200 N·m')).toBeInTheDocument()
    expect(slider().getAttribute('aria-valuetext')).toContain('力矩 -0.200 N·m')
  })

  it('switches the current axis and clears the previous axis data', () => {
    setup(fixture, { index: 1 })
    fireEvent.click(screen.getByRole('button', { name: '伸缩' }))

    expect(screen.getByRole('button', { name: '伸缩' })).toHaveAttribute('aria-pressed', 'true')
    expect(slider().getAttribute('aria-valuetext')).toContain('100.00 mm')
    expect(slider().getAttribute('aria-valuetext')).toContain('推力 0.000 N')
    expect(screen.queryByText('1.100 rad')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '左指' }))
    expect(screen.getByRole('button', { name: '左指' })).toHaveAttribute('aria-pressed', 'true')
    expect(slider().getAttribute('aria-valuetext')).toContain('0.00 mm')
  })
})

describe('ChainSignals comparison', () => {
  const previous = trace('previous', axesTurn, [
    { t: 0, phase: 'lift', actual: { turn_0: 1 } },
    { t: 10, phase: 'lift', actual: { turn_0: 1.1 } },
    { t: 20, phase: 'lift', actual: { turn_0: 1.2 } },
    { t: 30, phase: 'lift', actual: { turn_0: 1.3 } },
    { t: 40, phase: 'lift', actual: { turn_0: 1.4 } },
    { t: 50, phase: 'transfer', actual: { turn_0: 1.5 } },
    { t: 60, phase: 'transfer', actual: { turn_0: 1.6 } },
    { t: 70, phase: 'transfer', actual: { turn_0: 1.7 } },
    { t: 80, phase: 'transfer', actual: { turn_0: 1.8 } },
  ])
  const current = trace('current', axesTurn, [
    { t: 0, phase: 'lift', actual: { turn_0: 2 } },
    { t: 10, phase: 'lift', actual: { turn_0: 2.2 } },
    { t: 20, phase: 'lift', actual: { turn_0: 2.4 } },
    { t: 30, phase: 'transfer', actual: { turn_0: 2.6 } },
    { t: 40, phase: 'transfer', actual: { turn_0: 2.8 } },
  ])

  it('aligns the previous attempt by phase progress, not clock time', () => {
    setup(current, { previous, index: 1 })
    expect(document.querySelectorAll('.physical-signals__prior').length).toBe(0)

    const toggle = screen.getByRole('switch', { name: /对比上次/ })
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(toggle)

    expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(document.querySelectorAll('.physical-signals__prior').length).toBe(2)
    expect(document.querySelectorAll('.physical-signals__prior-dot').length).toBe(2)
    expect(screen.getByText(/本次抬升 50% ↔ 前次抬升 50%/)).toBeInTheDocument()
    expect(screen.getByText(/前次 0\.02 s/)).toBeInTheDocument()
    expect(screen.getByText(/前次 0\.08 s/)).toBeInTheDocument()
    expect(screen.getByText('前次 1.200 rad')).toBeInTheDocument()
  })

  it('keeps the comparison while the playhead moves and drops it on request', () => {
    const { rerender, onSeek } = setup(current, { previous, index: 1 })
    const toggle = screen.getByRole('switch', { name: /对比上次/ })
    fireEvent.click(toggle)
    rerender(<ChainSignals trace={current} previous={previous} index={2} onSeek={onSeek} />)

    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByText(/本次抬升 100% ↔ 前次抬升 100%/)).toBeInTheDocument()
    expect(screen.getByText('前次 1.400 rad')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('switch'))
    expect(document.querySelectorAll('.physical-signals__prior').length).toBe(0)
    expect(document.querySelectorAll('.physical-signals__prior-dot').length).toBe(0)
  })

  it('leaves a phase the previous attempt lacks blank', () => {
    const liftOnly = trace('lift-only', axesTurn, [
      { t: 0, phase: 'lift', actual: { turn_0: 1 } },
      { t: 10, phase: 'lift', actual: { turn_0: 1.2 } },
      { t: 20, phase: 'lift', actual: { turn_0: 1.4 } },
      { t: 30, phase: 'lift', actual: { turn_0: 1.6 } },
      { t: 40, phase: 'lift', actual: { turn_0: 1.8 } },
    ])
    setup(current, { previous: liftOnly, index: 3 })
    fireEvent.click(screen.getByRole('switch', { name: /对比上次/ }))

    expect(screen.getByText(/本次横移：前次无此阶段，留空/)).toBeInTheDocument()
    expect(document.querySelectorAll('.physical-signals__prior-dot').length).toBe(0)
    const prior = series().position.querySelector('.physical-signals__prior')
    expect(prior?.getAttribute('d')).not.toContain('L1000')
    expect(prior?.getAttribute('d')).toContain('L500.000')
  })
})

describe('ChainSignals structure switch', () => {
  const pivot = trace('pivot', axes5, [
    { t: 0, phase: 'lower', actual: { turn_0: 1, z: 0.04 } },
    { t: 10, phase: 'lower', actual: { turn_0: 1.1, z: 0.038 } },
    { t: 20, phase: 'lower', actual: { turn_0: 1.2, z: 0.036 } },
  ])
  const retry = trace('retry', axes6, [
    { t: 0, phase: 'lower', actual: { turn_0: 2, reach: 0.1, z: 0.041 } },
    { t: 10, phase: 'lower', actual: { turn_0: 2.1, reach: 0.1, z: 0.039 } },
    { t: 20, phase: 'lower', actual: { turn_0: 2.2, reach: 0.1, z: 0.037 } },
  ])
  const linear = trace('linear', axes4, [
    { t: 0, phase: 'lower', actual: { reach: 0.1, z: 0.041 } },
    { t: 10, phase: 'lower', actual: { reach: 0.1, z: 0.039 } },
    { t: 20, phase: 'lower', actual: { reach: 0.1, z: 0.037 } },
  ])

  it('clears the comparison when the new structure omits the selected axis', () => {
    const { rerender, onSeek } = setup(retry, { previous: pivot, index: 1 })
    fireEvent.click(screen.getByRole('switch', { name: /对比上次/ }))
    expect(document.querySelectorAll('.physical-signals__prior').length).toBe(2)

    rerender(<ChainSignals trace={linear} previous={pivot} index={1} onSeek={onSeek} />)

    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
    expect(document.querySelectorAll('.physical-signals__prior').length).toBe(0)
    expect(document.querySelector('.physical-signals')).toHaveAttribute('data-axis', 'reach')
    expect(document.querySelector('.physical-signals')).toHaveAttribute('data-comparing', 'false')
    expect(screen.getByRole('button', { name: '伸缩' })).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(screen.getByRole('button', { name: '升降' }))
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false')
    expect(document.querySelectorAll('.physical-signals__prior').length).toBe(0)
  })
})

describe('ChainSignals seek', () => {
  const fixture = trace('seek', axes4, [
    { t: 0, phase: 'lift', actual: { reach: 0.1 } },
    { t: 10, phase: 'lift', actual: { reach: 0.1 } },
    { t: 20, phase: 'lift', actual: { reach: 0.1 } },
    { t: 30, phase: 'lift', actual: { reach: 0.1 } },
    { t: 40, phase: 'lift', actual: { reach: 0.1 } },
  ])

  it('maps pointer and keyboard input to the same recorded frame indices', () => {
    const { onSeek, rerender } = setup(fixture, { index: 0 })
    const seek = slider()
    Object.defineProperty(seek, 'getBoundingClientRect', {
      value: () => ({
        left: 0,
        width: 200,
        top: 0,
        height: 100,
        right: 200,
        bottom: 100,
        x: 0,
        y: 0,
      }),
    })
    Object.defineProperty(seek, 'setPointerCapture', { value: vi.fn() })
    Object.defineProperty(seek, 'hasPointerCapture', { value: vi.fn(() => true) })

    fireEvent.pointerDown(seek, { button: 0, isPrimary: true, clientX: 100, pointerId: 1 })
    expect(onSeek).toHaveBeenLastCalledWith(2)

    rerender(<ChainSignals trace={fixture} index={2} onSeek={onSeek} />)
    fireEvent.keyDown(slider(), { key: 'ArrowRight' })
    expect(onSeek).toHaveBeenLastCalledWith(3)
    fireEvent.keyDown(slider(), { key: 'ArrowLeft' })
    expect(onSeek).toHaveBeenLastCalledWith(1)
    fireEvent.keyDown(slider(), { key: 'Home' })
    expect(onSeek).toHaveBeenLastCalledWith(0)
    fireEvent.keyDown(slider(), { key: 'End' })
    expect(onSeek).toHaveBeenLastCalledWith(4)
  })

  it('seeks only while the pointer is captured', () => {
    const { onSeek } = setup(fixture, { index: 0 })
    const seek = slider()
    Object.defineProperty(seek, 'getBoundingClientRect', {
      value: () => ({
        left: 0,
        width: 200,
        top: 0,
        height: 100,
        right: 200,
        bottom: 100,
        x: 0,
        y: 0,
      }),
    })
    const captured = vi.fn(() => false)
    Object.defineProperty(seek, 'hasPointerCapture', { value: captured })

    fireEvent.pointerMove(seek, { clientX: 180, pointerId: 1 })
    expect(onSeek).not.toHaveBeenCalled()

    captured.mockReturnValue(true)
    fireEvent.pointerMove(seek, { clientX: 180, pointerId: 1 })
    expect(onSeek).toHaveBeenLastCalledWith(4)
  })

  it('ignores secondary buttons and modified keys', () => {
    const { onSeek } = setup(fixture, { index: 2 })
    const seek = slider()
    Object.defineProperty(seek, 'getBoundingClientRect', {
      value: () => ({
        left: 0,
        width: 200,
        top: 0,
        height: 100,
        right: 200,
        bottom: 100,
        x: 0,
        y: 0,
      }),
    })

    fireEvent.pointerDown(seek, { button: 2, clientX: 100, pointerId: 1 })
    fireEvent.keyDown(seek, { key: 'ArrowRight', ctrlKey: true })
    expect(onSeek).not.toHaveBeenCalled()
  })
})

describe('ChainSignals peaks and zero range', () => {
  const spiky = trace(
    'spiky',
    ['turn_0'],
    [
      {
        t: 0,
        phase: 'close',
        actual: { turn_0: 0 },
        command: { turn_0: 0 },
        effort: { turn_0: 0.1 },
      },
      {
        t: 10,
        phase: 'close',
        actual: { turn_0: 0.001 },
        command: { turn_0: 0 },
        effort: { turn_0: -6.032 },
      },
      {
        t: 20,
        phase: 'close',
        actual: { turn_0: 0.5 },
        command: { turn_0: 0 },
        effort: { turn_0: 0.4 },
      },
      {
        t: 30,
        phase: 'close',
        actual: { turn_0: 0.001 },
        command: { turn_0: 0 },
        effort: { turn_0: -0.001 },
      },
    ],
  )

  it('keeps single-frame spikes and both effort signs in the paths', () => {
    setup(spiky, { index: 1 })

    const position = series().position.querySelectorAll('.physical-signals__line')[1]
    expect(position?.getAttribute('d')).toBe(
      'M0.000 100.000L333.333 99.800L666.667 0.000L1000.000 99.800',
    )
    const effort = series().effort.querySelector('.physical-signals__line')
    expect(effort?.getAttribute('d')).toContain('L333.333 100.000')
    expect(effort?.getAttribute('d')).toContain('L666.667 0.000')
    expect(series().effort.querySelector('.physical-signals__grid')?.getAttribute('d')).not.toContain(
      'M0 6.219H1000',
    )
    expect(series().effort.querySelector('.physical-signals__zero')?.getAttribute('d')).toBe(
      'M0 6.219H1000',
    )
    expect(screen.getByText('-6.032 N·m')).toBeInTheDocument()
    expect(slider().getAttribute('aria-valuetext')).toContain('力矩 -6.032 N·m')
  })

  it('locates the signed effort peak and the position-error peak', () => {
    const { onSeek } = setup(spiky, { index: 0 })
    const effortPeak = screen.getByRole('button', {
      name: /定位本次力矩峰值 -6\.032 N·m，0\.01 秒/,
    })
    fireEvent.click(effortPeak)
    expect(onSeek).toHaveBeenLastCalledWith(1)

    const errorPeak = screen.getByRole('button', {
      name: /定位本次第 1 转轴位置误差峰值 0\.500 rad，0\.02 秒/,
    })
    fireEvent.click(errorPeak)
    expect(onSeek).toHaveBeenLastCalledWith(2)
  })

  it('draws a flat line without NaN when the range is zero', () => {
    const flat = trace('flat', axes4, [
      {
        t: 0,
        phase: 'lift',
        actual: { reach: 0.14 },
        command: { reach: 0.14 },
        effort: { reach: 0 },
      },
      {
        t: 10,
        phase: 'lift',
        actual: { reach: 0.14 },
        command: { reach: 0.14 },
        effort: { reach: 0 },
      },
    ])
    const { container } = setup(flat, { index: 0 })

    const lines = [...container.querySelectorAll<SVGPathElement>('.physical-signals__line')]
    expect(lines.length).toBe(3)
    for (const line of lines) {
      expect(line.getAttribute('d')).not.toMatch(/NaN|Infinity/)
      expect(line.getAttribute('d')).toBe('M0.000 50.000L1000.000 50.000')
    }
    expect(container.querySelectorAll('.physical-signals__fill').length).toBe(0)
    expect(screen.getAllByText('140.0').length).toBe(2)
    expect(screen.getAllByText('0.000').length).toBe(2)
  })

  it('disables seek and peaks for a single-frame trace', () => {
    const one = trace('one', axes4, [
      { t: 0, phase: 'lift', actual: { reach: 0.14 }, command: { reach: 0.14 } },
    ])
    const { container } = setup(one, { index: 0 })

    expect(slider()).toHaveAttribute('aria-disabled', 'true')
    expect(slider()).toHaveAttribute('tabindex', '-1')
    expect(screen.getByRole('button', { name: /定位本次伸缩位置误差峰值/ })).toBeDisabled()
    expect(container.querySelectorAll('.physical-signals__points').length).toBe(2)
  })
})

describe('ChainSignals grip, contact and load loss', () => {
  const fixture = trace('grip', axes4, [
    { t: 0, phase: 'close', actual: { reach: 0.1 } },
    { t: 10, phase: 'close', actual: { reach: 0.1 }, touch: true, finger: [0.5, -0.25] },
    { t: 20, phase: 'close', actual: { reach: 0.1 }, touch: true, finger: [0.6, -0.3] },
    {
      t: 30,
      phase: 'close',
      actual: { reach: 0.1 },
      touch: true,
      finger: [0.7, -0.35],
      half: [15, 15, Number.NaN],
    },
    { t: 40, phase: 'release', actual: { reach: 0.1 } },
    { t: 50, phase: 'release', actual: { reach: 0.1 } },
  ])

  it('syncs both finger forces, block bottom and contact time to the playhead', () => {
    const { rerender, onSeek } = setup(fixture, { index: 2 })

    expect(screen.getByText(/左 0\.600 N · 右 -0\.300 N/)).toBeInTheDocument()
    expect(screen.getByText(/方块底高 45\.00 mm/)).toBeInTheDocument()
    expect(screen.getByText('接触 0.01 s 起（0.01 s）')).toBeInTheDocument()
    expect(screen.getByText(/接触合计 0\.02 s · 1 段 · 失载 1 次/)).toBeInTheDocument()

    rerender(<ChainSignals trace={fixture} index={4} onSeek={onSeek} />)
    expect(screen.getByText('失载 0.04 s')).toBeInTheDocument()

    rerender(<ChainSignals trace={fixture} index={0} onSeek={onSeek} />)
    expect(screen.getByText('未接触')).toBeInTheDocument()
  })

  it('shows a dash when the block extent is not finite', () => {
    setup(fixture, { index: 3 })
    expect(screen.getByText(/方块底高 —/)).toBeInTheDocument()
  })
})

describe('ChainSignals theme independence', () => {
  const fixture = trace('theme', axes6, [
    { t: 0, phase: 'close', actual: { turn_0: 1 } },
    { t: 10, phase: 'close', actual: { turn_0: 1.1 } },
  ])

  it.each([
    ['light', 'code'],
    ['dark', 'work'],
  ])('renders the same readings under %s/%s', (theme, mode) => {
    const onSeek = vi.fn()
    const { container } = render(
      <div data-theme={theme} data-mode={mode}>
        <ChainSignals trace={fixture} index={1} onSeek={onSeek} />
      </div>,
    )

    expect(slider().getAttribute('aria-valuetext')).toContain('1.100 rad')
    expect(container.querySelectorAll('.physical-signals__line').length).toBe(3)
    expect(container.innerHTML).not.toMatch(/#[0-9a-f]{3,8}|rgb\(|hsl\(/i)
  })
})

describe('ChainSignals empty states', () => {
  it('reports a structure without axes', () => {
    setup(trace('none', [], []))
    expect(screen.getByRole('status')).toHaveTextContent('该结构没有可绘制的关节轴。')
    expect(screen.queryByRole('slider')).not.toBeInTheDocument()
  })

  it('reports an axis without frames', () => {
    setup(trace('empty', axes4, []))
    expect(screen.getByRole('status')).toHaveTextContent('该轴没有仿真帧，未绘制曲线。')
    expect(screen.getByRole('button', { name: '伸缩' })).toBeInTheDocument()
  })

  it('reports a playhead outside the trace', () => {
    setup(trace('short', axes4, [{ t: 0, phase: 'lift' }]), { index: 4 })
    expect(screen.getByRole('status')).toHaveTextContent('当前游标不存在，未显示读数。')
  })

  it('reports a frame whose columns do not match the axes', () => {
    const broken = trace('broken', axes4, [{ t: 0, phase: 'lift' }])
    broken.frames[0]!.joints_si = [0, 0, 0]
    setup(broken)
    expect(screen.getByRole('status')).toHaveTextContent('该轴读数不完整，未绘制曲线。')
  })

  it('does not compare a trace with itself or an axis the previous trace lacks', () => {
    const current = trace('same', axes5, [
      { t: 0, phase: 'lift' },
      { t: 10, phase: 'lift' },
    ])
    const { rerender, onSeek } = setup(current, { previous: current, index: 0 })
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()

    const noReach = trace('no-reach', axes5, [
      { t: 0, phase: 'lift' },
      { t: 10, phase: 'lift' },
    ])
    const withReach = trace('with-reach', axes6, [
      { t: 0, phase: 'lift', actual: { reach: 0.1 } },
      { t: 10, phase: 'lift', actual: { reach: 0.1 } },
    ])
    rerender(<ChainSignals trace={withReach} previous={noReach} index={0} onSeek={onSeek} />)
    fireEvent.click(screen.getByRole('button', { name: '伸缩' }))
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
  })
})

// Verbatim slices from _workspace/artifacts/trylo-body-synthesis-20261212/cases.
// They prove the component reads the recorded contract, not hand-shaped views.
describe('ChainSignals real case slices', () => {
  const retryFirst = rawTrace('retry-first', axes5, [
    {
      t: 3200,
      phase: 'close',
      touch: false,
      finger: [0, 0],
      block: [-80, 0, 14.998381984951921],
      half: [15, 15, 15],
      joints: [
        2.060753653048621, -2.060753653048623, 0.015000000000000001, 0.015024918597478567,
        0.015024918597478567,
      ],
      command: [
        2.060753653048625, -2.060753653048625, 0.015, 0.015013100468750002, 0.015013100468750002,
      ],
      effort: [0, -2.842170943040401e-14, 0, 0.015489215463873052, 0.015489215463873052],
    },
    {
      t: 3210,
      phase: 'close',
      touch: true,
      finger: [0.19917949473643157, 0.1991538272369772],
      block: [-79.99999999941375, -6.66486770416026e-10, 14.998381984951878],
      half: [15.000000000274078, 15.000000000362894, 15.000000000630719],
      joints: [
        2.060753653223359, -2.06075365306311, 0.01500000000000124, 0.014988664498025708,
        0.014988663485922435,
      ],
      command: [
        2.060753653048625, -2.060753653048625, 0.015, 0.014968222045898438, 0.014968222045898438,
      ],
      effort: [
        -4.409072289490723e-7, 6.967525223444682e-9, -1.2158807294326834e-10, -0.1832862553860366,
        -0.18326734979839898,
      ],
    },
  ])
  const retrySecond = rawTrace('retry-second', axes6, [
    {
      t: 5750,
      phase: 'lower',
      touch: true,
      finger: [1.0131533944681115, 1.012483854668965],
      block: [80.00003203432365, 0.4840594449439425, 14.996122477495081],
      half: [15.000021516765724, 15.010288630323993, 15.010267550725674],
      joints: [
        1.0808390005117618, 0.09999999996117921, -1.0808390003051669, 0.015244081866122305,
        0.014996676418398368, 0.014996676418620736,
      ],
      command: [1.0808390005411683, 0.1, -1.0808390005411683, 0.015147415139525222, 0.0149, 0.0149],
      effort: [
        2.5055271635210374e-8, 3.315699359518476e-8, 3.4869600540332613e-9, 1.4845701616691258,
        -0.9645338209483327, -0.9645338512986825,
      ],
    },
    {
      t: 5760,
      phase: 'lower',
      touch: true,
      finger: [0.7837555232306621, 0.7801074752560925],
      block: [80.00003029076251, 0.4755469396915179, 14.97987576120163],
      half: [15.00002343056775, 15.001769510192663, 15.001748618553625],
      joints: [
        1.0808333179709841, 0.09999837164533382, -1.0808380369567212, 0.015122305772529822,
        0.014968509363725908, 0.014968414920337571,
      ],
      command: [1.0808390005411683, 0.1, -1.0808390005411683, 0.015045336819535085, 0.0149, 0.0149],
      effort: [
        0.0016354930297666215, 0.01948321997815583, -7.581271006529278e-5, -0.20400640259794045,
        -0.7254506539865986, -0.722753233823056,
      ],
    },
  ])
  const retryLowerFirst = rawTrace('retry-lower-first', axes5, [
    {
      t: 4930,
      phase: 'lower',
      touch: true,
      finger: [1.0726046641901652, 1.0726799854321283],
      block: [80.00009830821793, 0.5565898537299938, 40.549223936592306],
      half: [15.00193895754432, 15.005688988233295, 15.003852673213284],
      joints: [
        1.080839008771493, -1.0808390005726645, 0.04089135572486867, 0.014995542892047572,
        0.014995542943371614,
      ],
      command: [1.0808390005411683, -1.0808390005411683, 0.0395875800206704, 0.0149, 0.0149],
      effort: [
        5.149408366378339e-7, 1.5610339687555097e-9, 4.48047913954656, -0.9554297053960852,
        -0.9554301501246698,
      ],
    },
    {
      t: 4940,
      phase: 'lower',
      touch: true,
      finger: [1.075202187733209, 1.0752767791916171],
      block: [80.0000981443154, 0.5565893033903524, 38.54572196533588],
      half: [15.001920146844796, 15.005673604754373, 15.003856315638492],
      joints: [
        1.0808390053751071, -1.080839000559831, 0.03889040859164522, 0.014995543225982169,
        0.01499554325608759,
      ],
      command: [1.0808390005411683, -1.0808390005411683, 0.037575, 0.0149, 0.0149],
      effort: [
        3.0251737825892633e-7, 9.074625495486544e-10, 4.599683228630397, -0.9554330751124098,
        -0.9554333367501613,
      ],
    },
    {
      t: 4950,
      phase: 'lower',
      touch: true,
      finger: [1.0766178278185345, 1.0766917643777874],
      block: [80.00009777445695, 0.5565888539219338, 36.531967630561326],
      half: [15.001901393128858, 15.005658342785765, 15.003860100714833],
      joints: [
        1.080839003380424, -1.0808390005512787, 0.036877311157938956, 0.014995543571616355,
        0.014995543589404556,
      ],
      command: [1.0808390005411683, -1.0808390005411683, 0.0355624199793296, 0.0149, 0.0149],
      effort: [
        1.776583644641505e-7, 3.808935389315593e-10, 4.683307810485303, -0.9554365557774531,
        -0.955436710722438,
      ],
    },
  ])

  const polarFirst = rawTrace('polar-first', axes6, [
    {
      t: 3900,
      phase: 'close',
      touch: false,
      finger: [0, 0],
      block: [-80, 0, 14.998381984951921],
      half: [15, 15, 15],
      joints: [
        2.0728865258168874, 0.1, -2.0728865258168927, 0.013, 0.015024918597478565,
        0.015024918597478565,
      ],
      command: [
        2.072886525816891, 0.1, -2.072886525816891, 0.013, 0.015013100468750002,
        0.015013100468750002,
      ],
      effort: [0, 0, 0, 0, 0.015489215463873052, 0.015489215463873052],
    },
    {
      t: 3910,
      phase: 'close',
      touch: true,
      finger: [0.1992072944898673, 0.19917310318348258],
      block: [-80.00000000019794, -4.1493471171347323e-10, 14.99846430268507],
      half: [15.00000000068411, 15.00000000027443, 15.000000000852669],
      joints: [
        2.0728865262228156, 0.10000000004192462, -2.0728865260409854, 0.01300007085438203,
        0.014988665602717515, 0.014988664240819936,
      ],
      command: [
        2.072886525816891, 0.1, -2.072886525816891, 0.013, 0.014968222045898438,
        0.014968222045898438,
      ],
      effort: [
        -1.298160327678488e-6, -4.024431746074697e-6, 1.165192600183218e-7, -0.002879302492488023,
        -0.18330678895836172, -0.18328153889316923,
      ],
    },
  ])
  const linear = rawTrace('linear', axes4, [
    {
      t: 2000,
      phase: 'lift',
      touch: true,
      finger: [0.9566894018997188, 0.9566894019028207],
      block: [-80, 0, 59.260970173184695],
      half: [15.00000000010911, 15.000000000002245, 15.000000000111351],
      joints: [0.04, 0.05921607571984515, 0.014995668940190126, 0.014995668940190127],
      command: [0.04, 0.05951778849861936, 0.0149, 0.0149],
      effort: [0, -0.8015863528194132, -0.956689401901258, -0.9566894019012864],
    },
    {
      t: 2010,
      phase: 'lift',
      touch: true,
      finger: [0.9566894018995561, 0.9566894019029554],
      block: [-80, 0, 59.624702941263116],
      half: [15.000000000107653, 15.000000000002245, 15.000000000109898],
      joints: [0.04, 0.05959305692592932, 0.014995668940190126, 0.014995668940190127],
      command: [0.04, 0.05981357227698338, 0.0149, 0.0149],
      effort: [0, -0.49917506354336183, -0.956689401901258, -0.956689401901258],
    },
  ])

  it('reads the retry first attempt slice from the original frame', () => {
    setup(retryFirst, { index: 1 })
    expect(slider().getAttribute('aria-valuetext')).toContain('2.061 rad')
    expect(screen.getByText(/左 0\.199 N · 右 0\.199 N/)).toBeInTheDocument()
    expect(screen.getByText(/方块底高 0\.00 mm/)).toBeInTheDocument()
    expect(screen.getByText('接触 3.21 s 起（0.00 s）')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '伸缩' })).not.toBeInTheDocument()
  })

  it('reads the polar first attempt slice with negative grip effort', () => {
    setup(polarFirst, { index: 1 })
    fireEvent.click(screen.getByRole('button', { name: '左指' }))

    expect(slider().getAttribute('aria-valuetext')).toContain('14.99 mm')
    expect(screen.getByText('-0.183 N')).toBeInTheDocument()
    expect(screen.getByText(/左 0\.199 N · 右 0\.199 N/)).toBeInTheDocument()
    expect(screen.getByText('接触 3.91 s 起（0.00 s）')).toBeInTheDocument()
  })

  it('reads the linear attempt slice with block bottom and signed z effort', () => {
    setup(linear, { index: 1 })
    expect(screen.getByText(/方块底高 44\.62 mm/)).toBeInTheDocument()
    expect(screen.getByText('接触 2.00 s 起（0.01 s）')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '升降' }))
    expect(slider().getAttribute('aria-valuetext')).toContain('59.59 mm')
    expect(slider().getAttribute('aria-valuetext')).toContain('指令 59.81 mm')
    expect(screen.getByText('-0.499 N')).toBeInTheDocument()
    expect(slider().getAttribute('aria-valuetext')).toContain('推力 -0.499 N')
  })

  it('reads the retry second attempt slice and compares reach on the z axis', () => {
    const { rerender, onSeek } = setup(retrySecond, { previous: retryLowerFirst, index: 1 })
    fireEvent.click(screen.getByRole('button', { name: '升降' }))
    fireEvent.click(screen.getByRole('switch', { name: /对比上次/ }))

    expect(screen.getByText(/本次放下 100% ↔ 前次放下 100%/)).toBeInTheDocument()
    expect(screen.getByText(/前次 4.95 s/)).toBeInTheDocument()
    expect(screen.getByText('前次 36.88 mm')).toBeInTheDocument()
    expect(slider().getAttribute('aria-valuetext')).toContain('15.12 mm')

    fireEvent.click(screen.getByRole('button', { name: '伸缩' }))
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
    rerender(
      <ChainSignals trace={retrySecond} previous={retryLowerFirst} index={1} onSeek={onSeek} />,
    )
  })
})
