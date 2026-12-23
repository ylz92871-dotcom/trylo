import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { isResilience } from './resilience'
import { runSimulation } from './simulation-client'
import SimulationDialog from './SimulationDialog'
import { DEFAULT_EXPERIMENT, type Attempt, type Body, type Frame, type Resilience, type Robustness, type SimulationRun } from './types'

vi.mock('./simulation-client', () => ({ runSimulation: vi.fn() }))
vi.mock('./BodyScene', () => ({ BodyScene: () => null }))
afterEach(() => { cleanup(); vi.resetAllMocks() })

const input = { ...DEFAULT_EXPERIMENT, world: { ...DEFAULT_EXPERIMENT.world, friction_scale: .22 } }
const nominal: Body = { axes: 'xz', span_mm: 220, opening_mm: 42, rail_y_mm: 0, grip_force_n: 6, pad_friction: 1.1 }
const revised = { ...nominal, grip_force_n: 14 }
const pass = { verdict: 'pass', reason: 'verified' } as const
const slip = { verdict: 'fail', reason: 'slip' } as const
function check(body: Body, passed: boolean): Robustness {
  return { body, verdict: passed ? 'pass' : 'fail', passed: passed ? 3 : 2, trials: [
    { kind: 'mass_g', before: 65, after: 81.25, ...pass },
    { kind: 'friction_scale', before: .22, after: .044, ...(passed ? pass : slip) },
    { kind: 'reverse_x', before: false, after: true, ...pass },
  ] }
}

const first: Attempt = { id: 'original', body: nominal, choice: 'lowest_feasible_cost',
  metrics: {}, final_mm: [80, 0, 15], ...pass }
const last = { ...first, id: 'revised', body: revised, choice: 'robust_recovery' }
const baseline = check(nominal, false)
const final = check(revised, true)
const candidate = { body: revised, nominal: pass, robustness: final }
const report: Resilience = { baseline_id: first.id, baseline, selected: revised, status: 'recovered',
  reason: 'verified_all_conditions', candidates: [candidate] }

function simulate(attempt: Attempt, robustness: Robustness): SimulationRun {
  const frames = [0, 10].map((t_ms): Frame => ({ t_ms, phase: 'lift', tcp_mm: [0, 0, 30],
    gap_mm: 30, block_mm: [-80, 0, 15], quat_wxyz: [1, 0, 0, 0], touch: true,
    finger_n: [attempt.body.grip_force_n, attempt.body.grip_force_n] }))
  return { result: { task: input.task, scope: 'local', attempts: [attempt], ...pass },
    traces: [{ id: attempt.id, frames }], robustness }
}

it('requires the measured baseline, stock, perturbations, candidate, and verified replay to agree', () => {
  expect(isResilience(report, last, final, input)).toBe(true)
  expect(isResilience(report, last, final, DEFAULT_EXPERIMENT)).toBe(false)
  expect(isResilience(report, last, baseline, input)).toBe(false)
  expect(isResilience(report, { ...last, id: first.id }, final, input)).toBe(false)
  expect(isResilience(report, last, final, { ...input, stock: { ...input.stock, grip_forces_n: [1, 6] } })).toBe(false)
  for (const invalid of [
    { selected: nominal }, { status: 'already_robust' }, { baseline: final },
    { candidates: [] }, { candidates: [candidate, candidate] },
    { candidates: [{ ...candidate, nominal: slip }] },
    { candidates: [{ ...candidate, robustness: { ...final, trials: final.trials.map(t =>
      t.kind === 'mass_g' ? { ...t, after: 66 } : t) } }] },
  ]) expect(isResilience({ ...report, ...invalid }, last, final, input)).toBe(false)
})

it('keeps failed and uncertain searches on the original design', () => {
  const unresolved = { ...report, candidates: [], selected: null, reason: 'no_grip_upgrade', status: 'unresolved' }
  expect(isResilience(unresolved, first, baseline, input)).toBe(true)
  expect(isResilience({ ...unresolved, status: 'unknown' }, first, baseline, input)).toBe(true)
  expect(isResilience({ ...unresolved, candidates: [candidate] }, first, baseline, input)).toBe(false)
  expect(isResilience({ ...unresolved, selected: revised }, first, baseline, input)).toBe(false)
  const verified = check(nominal, true)
  expect(isResilience({ ...unresolved, selected: nominal, baseline: verified, status: 'already_robust' },
    first, verified, input)).toBe(true)
})

function click(label: string) {
  fireEvent.click(screen.getByRole('button', { name: label }))
}

it('searches on the original task, compares only its baseline and returns without a new request', async () => {
  vi.mocked(runSimulation).mockResolvedValueOnce({ ...simulate(last, final), resilience: report })
  render(<SimulationDialog embedded session={{ input, run: simulate(first, baseline) }} unavailable={null} />)
  click('复核')
  click('自动选型并复测')
  expect(await screen.findByText('新构型通过全部复测')).toBeVisible()
  expect(runSimulation).toHaveBeenCalledWith(input, expect.any(AbortSignal), 'optimize')
  expect(screen.getByText('每指 6 → 14 N')).toBeVisible()
  fireEvent.click(screen.getByText(/选型过程/))
  expect(screen.getByText('减摩后搬运中滑落')).toBeVisible()
  click('曲线')
  fireEvent.click(screen.getByRole('switch', { name: '对比前一次' }))
  expect(screen.getByText('原构型 · 6 N')).toBeVisible()
  expect(screen.getAllByText('+8.000 N')).toHaveLength(2)
  click('返回原复测')
  expect(screen.getByRole('button', { name: '摩擦倍率变化后重新选型' })).toBeVisible()
  click('曲线')
  expect(screen.queryByRole('switch', { name: '对比前一次' })).toBeNull()
  expect(runSimulation).toHaveBeenCalledTimes(1)
})

it('cancels a pending optimization without replacing the previously measured failure', () => {
  vi.mocked(runSimulation).mockReturnValueOnce(new Promise(() => {}))
  render(<SimulationDialog embedded session={{ input, run: simulate(first, baseline) }} unavailable={null} />)
  click('复核')
  click('自动选型并复测')
  click('停止仿真')
  expect(vi.mocked(runSimulation).mock.calls[0]?.[1].aborted).toBe(true)
  expect(screen.getByText('搬运中滑落')).toBeVisible()
  expect(screen.queryByRole('button', { name: '返回原复测' })).toBeNull()
})
