import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { ExperimentFields } from './ExperimentFields'
import SimulationDialog from './SimulationDialog'
import { runSimulation } from './simulation-client'
import { DEFAULT_EXPERIMENT, type Experiment } from './types'

vi.mock('./simulation-client', () => ({ runSimulation: vi.fn() }))
vi.mock('./BodyScene', () => ({ BodyScene: () => <div role="img" aria-label="搬运场景" /> }))
afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

function setup() {
  const change = vi.fn()
  function Editor() {
    const [value, setValue] = useState(DEFAULT_EXPERIMENT)
    return (
      <form aria-label="搬运">
        <ExperimentFields value={value} disabled={false} onChange={next => {
          setValue(next)
          change(next)
        }} />
      </form>
    )
  }
  render(<Editor />)
  return { change, form: screen.getByRole('form') }
}

function edit(name: string, value: string) {
  const input = screen.getByRole('spinbutton', { name })
  fireEvent.change(input, { target: { value } })
  return input
}

async function openParameters(mode: 'code' | 'work') {
  render(<div data-mode={mode}><SimulationDialog embedded unavailable={null} /></div>)
  expect(await screen.findByRole('img', { name: '搬运场景' })).toBeVisible()
  expect(screen.queryByRole('spinbutton')).toBeNull()
  const parameters = screen.getByRole('button', { name: '参数' })
  fireEvent.click(parameters)
  return parameters
}

describe('offline experiment fields', () => {
  it('uses the square tray footprint and includes contact at the outside wall', () => {
    const { form } = setup()
    expect(screen.queryByText(/起点未避开托盘/)).toBeNull()
    edit('终点 X (mm)', '-16')
    edit('终点 Y (mm)', '64')
    expect(screen.getByText(/起点未避开托盘/)).toHaveTextContent('至少一轴应超过 64 mm')
    expect(form).toBeValid()
    edit('终点 Y (mm)', '-64.001')
    expect(screen.queryByText(/起点未避开托盘/)).toBeNull()
    edit('终点 X (mm)', '-144.001')
    edit('终点 Y (mm)', '0')
    expect(screen.queryByText(/起点未避开托盘/)).toBeNull()
    edit('方块边长 (mm)', '31')
    expect(screen.getByText(/起点未避开托盘/)).toHaveTextContent('至少一轴应超过 64.5 mm')
  })

  it('reports a tight tray without assuming calibration uncertainty or preventing a deliberate run', async () => {
    const parameters = await openParameters('work')
    edit('托盘内宽 (mm)', '30.1')
    expect(screen.queryByText(/托盘内宽 .*mm，/)).toBeNull()
    edit('托盘内宽 (mm)', '30')
    expect(screen.getByText(/托盘内宽 30 mm，/)).toHaveTextContent('方块边长 30 mm')
    edit('托盘内宽 (mm)', '28')
    edit('终点 X (mm)', '-50')
    expect(screen.getByText(/托盘内宽 28 mm，/)).toBeVisible()
    expect(screen.getByText(/起点未避开托盘/)).toBeVisible()
    expect(screen.getByText('仍可运行仿真')).toBeVisible()
    fireEvent.click(parameters)
    expect(parameters).toHaveAttribute('aria-pressed', 'false')
    expect(runSimulation).not.toHaveBeenCalled()
    vi.mocked(runSimulation).mockReturnValueOnce(new Promise(() => {}))
    fireEvent.click(screen.getByRole('button', { name: '运行仿真' }))
    expect(runSimulation).toHaveBeenCalledWith({
      ...DEFAULT_EXPERIMENT,
      task: { ...DEFAULT_EXPERIMENT.task, tray_inner_mm: 28, target_mm: [-50, 0] },
    }, expect.any(AbortSignal))
  })

  it('groups common properties and derives the horizontal distance from both coordinates', () => {
    setup()
    expect(screen.getByRole('heading', { name: '搬运任务' })).toBeVisible()
    expect(screen.getByRole('heading', { name: '方块与托盘' })).toBeVisible()
    expect(screen.getByText('平面间距 160 mm')).toBeVisible()
    edit('终点 X (mm)', '-77')
    edit('终点 Y (mm)', '4')
    expect(screen.getByText('平面间距 5 mm')).toBeVisible()
    edit('终点 X (mm)', '-80')
    edit('终点 Y (mm)', '0.002')
    expect(screen.getByText('平面间距 < 0.01 mm')).toBeVisible()
    expect(screen.getByRole('checkbox', { name: 'XZ' })).not.toBeVisible()
  })

  it('discards an invalid edit with Escape without resetting adjacent properties', () => {
    const { form } = setup()
    const mass = edit('质量 (g)', '73')
    const width = edit('托盘内宽 (mm)', '5')
    expect(form).toBeInvalid()
    expect(width).toHaveAccessibleDescription('范围 20–400 mm，按 Esc 恢复 90 mm。')
    fireEvent.keyDown(width, { key: 'Escape' })
    expect(width).toHaveValue(90)
    expect(width).not.toHaveAccessibleDescription()
    expect(mass).toHaveValue(73)
    expect(form).toBeValid()
  })

  it('edits the complete task without losing the other numbers or submitting a form', () => {
    const { change, form } = setup()
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByRole('spinbutton', { name: '起点 X (mm)' })).toBeVisible()
    expect(screen.getByRole('spinbutton', { name: '摩擦倍率' })).not.toBeVisible()
    edit('起点 X (mm)', '-1000')
    edit('起点 Y (mm)', '10')
    edit('终点 X (mm)', '120')
    edit('终点 Y (mm)', '-34.5')
    edit('方块边长 (mm)', '32.5')
    edit('质量 (g)', '70')
    edit('托盘内宽 (mm)', '85')
    edit('盘沿高度 (mm)', '15')
    edit('松手后稳定时间 (ms)', '500')
    expect(form).toBeValid()
    expect(change).toHaveBeenLastCalledWith({ ...DEFAULT_EXPERIMENT, task: {
      start_mm: [-1000, 10], target_mm: [120, -34.5], size_mm: 32.5, mass_g: 70,
      tray_inner_mm: 85, rim_mm: 15, hold_ms: 500,
    } })
    expect(DEFAULT_EXPERIMENT.task.start_mm).toEqual([-80, 0])
  })

  it('lets the enclosing form prevent incomplete and out-of-domain edits', () => {
    const { change, form } = setup()
    expect(edit('起点 X (mm)', '')).toHaveValue(null)
    expect(form).toBeInvalid()
    expect(change).toHaveBeenLastCalledWith(DEFAULT_EXPERIMENT)
    for (const [label, bad, good] of [
      ['起点 X (mm)', '-1001', '1000'], ['方块边长 (mm)', '23.9', '40'], ['质量 (g)', '201', '20'],
      ['托盘内宽 (mm)', '19', '400'], ['盘沿高度 (mm)', '81', '1'], ['松手后稳定时间 (ms)', '1.5', '1'],
    ] as const) {
      expect(edit(label, bad)).toBeInvalid()
      expect(edit(label, good)).toBeValid()
    }
    expect(form).toBeValid()
  })

  it('clears invalid drafts on reset even when the last valid number was already the default', async () => {
    const parameters = await openParameters('work')
    const start = edit('起点 X (mm)', '')
    fireEvent.click(screen.getByText('仿真条件'))
    const friction = edit('摩擦倍率', '0')
    fireEvent.click(screen.getByText('仿真条件'))
    fireEvent.click(parameters)
    expect(parameters).toHaveAttribute('aria-pressed', 'true')
    expect(start).toBeVisible()
    expect(start).toHaveAccessibleDescription('范围 ±1000 mm，按 Esc 恢复当前轴。')
    expect(friction).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '运行仿真' }))
    expect(runSimulation).not.toHaveBeenCalled()
    expect(friction).toBeVisible()
    expect(start).toHaveValue(null)
    fireEvent.click(screen.getByRole('button', { name: '恢复默认参数' }))
    expect(screen.getByRole('spinbutton', { name: '起点 X (mm)' })).toHaveValue(-80)
    fireEvent.click(screen.getByText('仿真条件'))
    expect(screen.getByRole('spinbutton', { name: '摩擦倍率' })).toHaveValue(1)
  })

  it('keeps edits when returning to the scene and submits them only on explicit run', async () => {
    const parameters = await openParameters('code')
    const target = edit('终点 Y (mm)', '-34')
    fireEvent.click(screen.getByText('可用库存'))
    fireEvent.click(screen.getByRole('checkbox', { name: 'XZ' }))
    fireEvent.click(parameters)
    expect(target).not.toBeVisible()
    expect(runSimulation).not.toHaveBeenCalled()
    vi.mocked(runSimulation).mockReturnValueOnce(new Promise(() => {}))
    fireEvent.click(screen.getByRole('button', { name: '运行仿真' }))
    expect(runSimulation).toHaveBeenCalledWith({
      ...DEFAULT_EXPERIMENT,
      task: { ...DEFAULT_EXPERIMENT.task, target_mm: [80, -34] },
      stock: { ...DEFAULT_EXPERIMENT.stock, axes: ['xyz'] },
    }, expect.any(AbortSignal))
    expect(parameters).toBeDisabled()
  })

  it('allows missing parts and restores stock in its original order', () => {
    const { change, form } = setup()
    fireEvent.click(screen.getByText('可用库存'))
    const axes = screen.getByRole('checkbox', { name: 'XZ' })
    const other = screen.getByRole('checkbox', { name: 'XYZ' })
    const opening = screen.getByRole('checkbox', { name: '42 mm' })
    fireEvent.click(axes)
    fireEvent.click(other)
    fireEvent.click(opening)
    expect(screen.getByText('缺件')).toBeVisible()
    expect(form).toBeValid()
    expect(change).toHaveBeenLastCalledWith({ ...DEFAULT_EXPERIMENT,
      stock: { ...DEFAULT_EXPERIMENT.stock, axes: [], openings_mm: [60] } })
    fireEvent.click(other)
    fireEvent.click(axes)
    fireEvent.click(opening)
    expect(change).toHaveBeenLastCalledWith(DEFAULT_EXPERIMENT)
    expect(DEFAULT_EXPERIMENT.stock.axes).toEqual(['xz', 'xyz'])
  })

  it('keeps travel, force per finger and pad options in separate stock columns', () => {
    const { change } = setup()
    fireEvent.click(screen.getByText('可用库存'))
    for (const name of ['320 mm', '6 N', '0.35']) {
      fireEvent.click(screen.getByRole('checkbox', { name }))
    }
    expect(change).toHaveBeenLastCalledWith({ ...DEFAULT_EXPERIMENT,
      stock: { ...DEFAULT_EXPERIMENT.stock, spans_mm: [220], grip_forces_n: [1, 14], pad_frictions: [1.1] } })
  })

  it('keeps offsets, low friction, installation and visibility independent', () => {
    const { change, form } = setup()
    fireEvent.click(screen.getByText('仿真条件'))
    expect(edit('夹具偏移 Z (mm)', '8.1')).toBeInvalid()
    edit('夹具偏移 X (mm)', '4')
    edit('夹具偏移 Y (mm)', '-3')
    edit('夹具偏移 Z (mm)', '2')
    expect(edit('摩擦倍率', '0')).toBeInvalid()
    edit('摩擦倍率', '0.22')
    expect(screen.getByText('已调整 2 项')).toBeVisible()
    for (const name of ['X 轴反装', 'Y 轴反装', '遮挡观测']) {
      fireEvent.click(screen.getByRole('checkbox', { name }))
    }
    expect(form).toBeValid()
    expect(change).toHaveBeenLastCalledWith({ ...DEFAULT_EXPERIMENT, world: {
      offset_mm: [4, -3, 2], friction_scale: 0.22, reverse_x: true, reverse_y: true, blind: true,
    } })
  })

  it('takes replacement values and busy state from the parent', () => {
    const change = vi.fn()
    const view = render(<ExperimentFields value={DEFAULT_EXPERIMENT} onChange={change} disabled={false} />)
    fireEvent.click(screen.getByText('可用库存'))
    fireEvent.click(screen.getByText('仿真条件'))
    const value: Experiment = { ...DEFAULT_EXPERIMENT, stock: { ...DEFAULT_EXPERIMENT.stock, axes: ['xyz'] },
      task: { ...DEFAULT_EXPERIMENT.task, start_mm: [10, 20] } }
    view.rerender(<ExperimentFields value={value} onChange={change} disabled />)
    expect(screen.getByRole('checkbox', { name: 'XZ' })).not.toBeChecked()
    expect(screen.getByRole('spinbutton', { name: '起点 X (mm)' })).toHaveValue(10)
    for (const field of [...screen.getAllByRole('spinbutton'), ...screen.getAllByRole('checkbox')]) {
      expect(field).toBeDisabled()
    }
    expect(change).not.toHaveBeenCalled()
  })
})
