import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BodyReport } from './BodyReport'
import { DEFAULT_EXPERIMENT, type Attempt, type EpisodeResult, type SeriesResult } from './types'

afterEach(cleanup)

const initial: Attempt = {
  id: 'first',
  choice: 'lowest_feasible_cost',
  body: { axes: 'xz', span_mm: 220, opening_mm: 42, grip_force_n: 1, pad_friction: 1.1, rail_y_mm: 3 },
  verdict: 'fail',
  reason: 'no_grasp',
  final_mm: [-80, 0, 15],
  metrics: { peak_bottom_mm: 0, contact_samples: 28, min_carry_finger_n: null },
}

const improved: Attempt = {
  ...initial,
  id: 'next',
  choice: 'increase_support_after_no_grasp',
  body: { ...initial.body, grip_force_n: 6 },
  verdict: 'pass',
  reason: 'verified',
  final_mm: [80, 0, 15],
  metrics: { hold_ms: 400, min_margin_mm: 30, min_carry_finger_n: 5.71 },
}

const result: EpisodeResult = {
  scope: 'simulation',
  task: DEFAULT_EXPERIMENT.task,
  verdict: 'pass',
  reason: 'verified',
  attempts: [initial, improved],
}

describe('BodyReport', () => {
  it('projects the selected track without changing it locally', () => {
    const select = vi.fn()
    const view = render(<BodyReport result={result} selectedId="next" onSelect={select} />)
    const first = screen.getByRole('button', { name: /未能抓起/ })
    expect(first).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(first)
    expect(select).toHaveBeenCalledWith('first')
    expect(first).toHaveAttribute('aria-pressed', 'false')
    view.rerender(<BodyReport result={result} selectedId="first" onSelect={select} />)
    expect(first).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText(/第 2 次通过/)).toBeVisible()
    expect(screen.getByText(/1 → 6 N/)).toBeVisible()
  })

  it('does not reopen an earlier disclosure after changing the result', () => {
    const view = render(<BodyReport result={result} />)
    fireEvent.click(screen.getByRole('button', { name: /未能抓起/ }))
    view.rerender(<BodyReport result={{ ...result, verdict: 'unknown', reason: 'missing_observation', attempts: [] }} />)
    view.rerender(<BodyReport result={result} />)
    expect(screen.getByRole('button', { name: /未能抓起/ })).toHaveAttribute('aria-expanded', 'false')
  })

  it('opens evidence locally in chat and keeps a measured zero distinct from missing values', () => {
    render(<BodyReport result={result} />)
    const first = screen.getByRole('button', { name: /未能抓起/ })
    expect(first).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(first)
    expect(first).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('0 mm')).toBeVisible()
    expect(screen.queryByText('单指最小接触力')).not.toBeInTheDocument()
    expect(screen.queryByText('驱动估算')).not.toBeInTheDocument()
  })

  it('opens calibration and drive details without redirecting playback', () => {
    const select = vi.fn()
    const measured: Attempt = {
      ...improved,
      calibration: { offset_mm: [4, -3, 2], uncertainty_mm: 0.15, axis_sign: { x: -1, z: 1 } },
      electrical: {
        axes: { left: { peak_current_a: 0.966325 }, right: { peak_current_a: null } },
        duration_ms: 4820, step_ms: 1, copper_loss_j: 7.24655, positive_work_j: 0.39188, assumptions: [],
      },
    }
    render(<BodyReport result={{ ...result, attempts: [initial, measured] }} selectedId="first" onSelect={select} />)
    const toggle = screen.getByRole('button', { name: '第 2 次尝试详情' })
    fireEvent.click(toggle)
    expect(select).not.toHaveBeenCalled()
    expect(screen.getByText(/4, -3, 2 mm/)).toBeVisible()
    expect(screen.getByText(/X 轴反向/)).toBeVisible()
    expect(screen.getByText(/0.9663 A/)).toBeVisible()
    expect(screen.getByText(/7.247 J/)).toBeVisible()
    expect(screen.getByText(/1.503 W/)).toBeVisible()
    expect(screen.getByText(/不含/)).toBeVisible()
    fireEvent.click(toggle)
    expect(screen.queryByText(/7.247 J/)).not.toBeInTheDocument()
  })

  it('separates a blind observation from a blocked design and never invents a trial', () => {
    const empty: EpisodeResult = { ...result, verdict: 'unknown', reason: 'missing_observation', attempts: [] }
    const view = render(<BodyReport result={empty} />)
    expect(screen.getByText('缺少观测数据')).toBeVisible()
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByText('搬运完成')).toBeNull()
    view.rerender(<BodyReport result={{
      ...empty, verdict: 'fail', reason: 'no_feasible_body',
      search: { feasible_count: 0, rejected: { missing_y_axis: 12 }, suggestions: [] },
    }} />)
    expect(screen.getByText(/横向移动需要 Y 轴/)).toBeVisible()
    expect(screen.queryByText('缺少观测数据')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('keeps the overall unknown verdict after a failed trial and a subsequent probe failure', () => {
    render(<BodyReport result={{
      ...result, verdict: 'unknown', reason: 'inconsistent_probes', attempts: [initial],
    }} />)
    expect(screen.getByText('标定结果不一致')).toBeVisible()
    expect(screen.getByRole('button', { name: /未能抓起/ })).toBeVisible()
    expect(screen.queryByText('搬运完成')).toBeNull()
  })

  it('locates evidence by attempt ID and separates withdrawn records from conflicts', () => {
    const transferred = { ...improved, id: 'other', choice: 'transfer_contact_recovery', body: { ...improved.body, axes: 'xyz' as const } }
    const counter = { ...initial, id: 'cheap', verdict: 'pass' as const, reason: 'verified' }
    const series: SeriesResult = {
      scope: result.scope,
      episodes: [
        { episode: 1, withdraw: [], attempts: [initial, improved], verdict: 'pass', reason: 'verified' },
        { episode: 2, withdraw: [], attempts: [transferred], verdict: 'pass', reason: 'verified' },
        { episode: 3, withdraw: [2], attempts: [counter], verdict: 'pass', reason: 'verified' },
      ],
      learning: {
        advisory_only: true, rules: [], conflicts: [{
          size_mm: 30, failed_ratio: 3.45, recovered_ratio: 20.7, failure: 'no_grasp',
          source_ids: ['first', 'next'], counterexample_ids: ['cheap'],
        }],
        revoked_ids: ['other'], revoked_pairs: [], disputed_ids: [], unknown_ids: [],
        evidence_ids: ['first', 'next', 'cheap'], scope: 'advisory',
      },
    }
    render(<BodyReport result={series} />)
    expect(screen.getByText(/复用夹持经验 · XYZ/)).toBeVisible()
    expect(screen.getByText(/撤回任务 2 的记录/)).toBeVisible()
    const disclosure = screen.getByText('经验依据')
    fireEvent.click(disclosure)
    expect(screen.getByText(/反例.*任务 3 第 1 次/)).toBeVisible()
    expect(screen.getByText(/任务 1 第 1 次、任务 1 第 2 次/)).toBeVisible()
    expect(screen.getByText(/已撤回.*任务 2 第 1 次/)).toBeVisible()
    expect(screen.queryByText('标定偏移')).toBeNull()
  })
})
