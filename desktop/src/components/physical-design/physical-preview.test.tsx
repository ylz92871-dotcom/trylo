import { useState } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { RightRail } from '../app-shell/RightRail'
import { PhysicalPreviewContext, usePhysicalPreview } from './physical-preview'
import { SimulationLauncher } from './SimulationLauncher'
import { runSimulation } from './simulation-client'
import { DEFAULT_EXPERIMENT } from './types'
import { experimentAfterFailure, isRobustness, isSolidAudit } from './simulation-review'
import { MotionIndex } from './MotionIndex'
import { assemblyRows } from './body-result-input'
import type { ToolMessage } from '../chat/types'
import type { Frame, SeriesResult } from './types'

vi.mock('./simulation-client', () => ({ runSimulation: vi.fn() }))
vi.mock('./BodyScene', () => ({ BodyScene: () => null }))
beforeAll(async () => { await import('./SimulationDialog') })
afterEach(() => { cleanup(); vi.resetAllMocks() })

function Shell({ scope, file = null, approval = false }: { scope: string; file?: string | null; approval?: boolean }) {
  const [visible, set] = useState(!!file)
  const dock = usePhysicalPreview({ scope, previewKey: file, visible, blocked: approval, reveal: () => set(true) })
  return (
    <PhysicalPreviewContext.Provider value={dock.open}>
      <SimulationLauncher initial={DEFAULT_EXPERIMENT} />
      <SimulationLauncher />
      <RightRail root={null} open={visible} preview={file && <input aria-label="原文件" defaultValue={file} key={file} />}
        inspection={dock.inspection} previewKey={dock.key ?? file}
        onClose={() => set(false)} onExpandPreview={dock.toggleExpanded} expandedPreview={dock.expanded} />
    </PhysicalPreviewContext.Provider>
  )
}

describe('physical preview ownership', () => {
  it.each(['work', 'code'])('keeps the %s conversation usable and releases its pending run on a new scope', async mode => {
    const app = render(<Shell scope={mode} />)
    fireEvent.click(screen.getByText('在侧栏预览'))
    const run = await screen.findByRole('button', { name: '运行仿真' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('tabpanel')).toContainElement(run)
    expect(runSimulation).not.toHaveBeenCalled()
    fireEvent.click(screen.getByLabelText('放大预览'))
    fireEvent.keyDown(screen.getByLabelText('恢复侧栏'), { key: 'Escape' })
    expect(screen.getByLabelText('放大预览')).toBeVisible()
    vi.mocked(runSimulation).mockReturnValueOnce(new Promise(() => {}))
    fireEvent.click(run)
    const signal = vi.mocked(runSimulation).mock.calls[0]![1]
    expect(signal.aborted).toBe(false)
    app.rerender(<Shell scope={mode + '-next'} />)
    expect(signal.aborted).toBe(true)
    expect(screen.queryByText('停止仿真')).toBeNull()
  })

  it('yields to a new file or approval, never reopens a stale experiment', async () => {
    const app = render(<Shell scope="x" file="one" />)
    fireEvent.click(screen.getByText('在侧栏预览'))
    await screen.findByText('运行仿真')
    app.rerender(<Shell scope="x" file="two" />)
    expect(screen.getByRole('tabpanel')).toContainElement(screen.getByDisplayValue('two'))
    fireEvent.click(screen.getByText('在侧栏预览'))
    await screen.findByText('运行仿真')
    app.rerender(<Shell scope="x" file="two" approval />)
    app.rerender(<Shell scope="x" file="two" />)
    expect(screen.queryByText('运行仿真')).toBeNull()
  })

  it.each(['work', 'code'])('restores the same %s file and cancels only the covering run', async mode => {
    render(<Shell scope={mode} file="example" />)
    fireEvent.click(screen.getByText('在侧栏预览'))
    const start = await screen.findByText('运行仿真')
    const original = screen.getByDisplayValue('example')
    expect(original).not.toBeVisible()
    fireEvent.click(screen.getByLabelText('返回上个预览'))
    expect(original).toBeVisible()
    expect(screen.getByRole('tab', { name: '预览' })).toHaveFocus()
    fireEvent.change(original, { target: { value: 'unsaved changes' } })
    fireEvent.click(screen.getByText('在侧栏预览'))
    expect(start).not.toBeInTheDocument()
    vi.mocked(runSimulation).mockReturnValueOnce(new Promise(() => {}))
    fireEvent.click(await screen.findByText('运行仿真'))
    const signal = vi.mocked(runSimulation).mock.calls[0]![1]
    fireEvent.click(screen.getByLabelText('放大预览'))
    fireEvent.click(screen.getByLabelText('返回上个预览'))
    expect(signal.aborted).toBe(true)
    expect(screen.getByRole('textbox', { name: '原文件' })).toBe(original)
    expect(original).toHaveValue('unsaved changes')
    expect(document.querySelectorAll('#result-preview')).toHaveLength(1)
    expect(screen.queryByLabelText('恢复侧栏')).toBeNull()
  })

  it('remembers a manual task within its scope, isolated from chat and other modes', async () => {
    const app = render(<Shell scope="code" />)
    async function openParameters(name: string) {
      fireEvent.click(screen.getByText(name))
      fireEvent.click(await screen.findByRole('button', { name: '参数' }))
      return screen.getByLabelText('起点 X (mm)')
    }
    fireEvent.change(await openParameters('打开搬运仿真'), { target: { value: '-107' } })
    const field = screen.getByLabelText('起点 X (mm)')
    fireEvent.click(screen.getByRole('tab', { name: '文件' }))
    fireEvent.click(screen.getByText('打开搬运仿真'))
    expect(field).toBeVisible()
    expect(field).toHaveValue(-107)
    fireEvent.click(screen.getByLabelText('收起面板'))
    expect(await openParameters('在侧栏预览')).toHaveValue(-80)
    fireEvent.click(screen.getByLabelText('收起面板'))
    expect(await openParameters('打开搬运仿真')).toHaveValue(-107)
    app.rerender(<Shell scope="work" />)
    expect(await openParameters('打开搬运仿真')).toHaveValue(-80)
  })
})

it('does not accept empty clearance claims or an unrelated design as robustness evidence', () => {
  const solid = { status: 'clear', samples: 0, peak_mm3: 0, at_ms: null, pair: null, engine: 'manifold3d' }
  expect(isSolidAudit(solid)).toBe(false)
  expect(isSolidAudit({ ...solid, samples: 483 })).toBe(true)
  const body = { axes: 'xz' as const, span_mm: 220, rail_y_mm: 3, opening_mm: 42, grip_force_n: 6, pad_friction: 1.1 }
  const pass = { verdict: 'pass', reason: 'verified' }
  const verified = { body, verdict: 'fail', passed: 2, trials: [
    { ...pass, kind: 'mass_g', before: 65, after: 81.25 },
    { verdict: 'fail', reason: 'no_grasp', kind: 'friction_scale', before: 0.22, after: 0.044 },
    { ...pass, kind: 'reverse_x', before: false, after: true },
  ] }
  expect(isRobustness(verified, body)).toBe(true)
  expect(isRobustness(verified, { ...body, grip_force_n: 1 })).toBe(false)
  expect(isRobustness({ ...verified, passed: 3 }, body)).toBe(false)
})

it('derives a trial from one failed condition without mutating the original request', () => {
  const original = { ...DEFAULT_EXPERIMENT, world: { ...DEFAULT_EXPERIMENT.world, friction_scale: .22 } }
  const failure = { kind: 'friction_scale' as const, before: .22, after: .044, verdict: 'fail' as const, reason: 'no_grasp' }
  const variant = experimentAfterFailure(original, failure)
  expect(variant?.world.friction_scale).toBe(.044)
  expect(variant?.stock).toBe(original.stock)
  expect(original.world.friction_scale).toBe(.22)
  expect(experimentAfterFailure(original, { ...failure, verdict: 'pass' })).toBeNull()
  expect(experimentAfterFailure(original, { ...failure, before: .25 })).toBeNull()
  expect(experimentAfterFailure(original, { ...failure, after: -2 })).toBeNull()
  expect(experimentAfterFailure(original, { ...failure, after: null })).toBeNull()
  expect(experimentAfterFailure(original, { ...failure, kind: 'reverse_x', before: false, after: true })?.world.reverse_x).toBe(true)
  expect(experimentAfterFailure(original, { ...failure, kind: 'mass_g', before: 65, after: 81.25 })?.task.mass_g).toBe(81.25)
})

it('seeks to the first measured sample of each phase, including later repetitions', () => {
  const frames = ['lift', 'lift', 'transfer', 'lift'].map((phase, i): Frame => ({
    t_ms: 10 * i, phase, tcp_mm: [0, 0, 20], gap_mm: 30, block_mm: [0, 0, 21],
    quat_wxyz: [1, 0, 0, 0], finger_n: [6, 6], touch: true,
  }))
  const seek = vi.fn()
  render(<MotionIndex frames={frames} index={2} seek={seek} />)
  expect(screen.getByRole('button', { name: /定位到横移/ })).toHaveAttribute('aria-current', 'step')
  fireEvent.click(screen.getByRole('button', { name: '定位到抬升，0.03 秒' }))
  expect(seek).toHaveBeenCalledWith(3)
})

it('binds batch designs to original episode tasks and preserves revocations', () => {
  const message: ToolMessage = { kind: 'tool', role: 'assistant', id: 'batch', createdAt: 1, status: 'done',
    summary: '{}', tool: 'mcp__trylo-body__study_bodies',
    input: { episodes: [{ task: { start_mm: [-80, 0], target_mm: [80, 0] } }] } }
  const result: SeriesResult = { scope: 'simulation',
    learning: { advisory_only: true, scope: 'batch', rules: [], conflicts: [], revoked_pairs: [],
      revoked_ids: ['v1'], disputed_ids: [], evidence_ids: [], unknown_ids: [] },
    episodes: [{ episode: 1, withdraw: [], verdict: 'fail', reason: 'no_grasp',
      attempts: [{ id: 'v1', verdict: 'fail', reason: 'no_grasp', final_mm: [-80, 0, 15],
        choice: 'lowest_feasible_cost', body: { axes: 'xz', span_mm: 220, rail_y_mm: 0,
          opening_mm: 42, grip_force_n: 1, pad_friction: 1.1 } }] }] }
  expect(assemblyRows(message, result)).toMatchObject([{ episode: 1, revoked: true, task: DEFAULT_EXPERIMENT.task }])
  expect(assemblyRows({ ...message, input: { episodes: [] } }, result)).toEqual([])
})
