import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChainReview } from './ChainReview'
import { makeChainRun } from './fixtures.test-support'
import { DEFAULT_CHAIN, type ChainInput, type ChainRun } from './types'

afterEach(cleanup)

function renderReview(run: ChainRun, active: number, input: ChainInput = DEFAULT_CHAIN) {
  const select = vi.fn()
  const view = render(
    <ChainReview
      input={input}
      result={run.result}
      traces={run.traces}
      active={active}
      onSelect={select}
    />,
  )
  return { ...view, select }
}

// The polar retry keeps the same chain and raises the grip from 1 N to 6 N.
function polarRun(): ChainRun {
  const { result, traces } = makeChainRun('retry')
  const first = result.attempts[0]!
  const second = result.attempts[1]!
  const improved = {
    ...second,
    choice: 'increase_grip' as const,
    assembly: { ...first.assembly, grip_force_n: 6 },
  }
  return {
    result: { ...result, attempts: [first, improved], selected_id: improved.id },
    traces: [traces[0]!, { ...traces[0]!, id: improved.id }],
  }
}

function ReviewHarness({ run }: { run: ChainRun }) {
  const [active, setActive] = useState(0)
  return (
    <ChainReview
      input={DEFAULT_CHAIN}
      result={run.result}
      traces={run.traces}
      active={active}
      onSelect={setActive}
    />
  )
}

describe('ChainReview', () => {
  it('keeps the overall pass bound to selected_id while the first failure is inspected', () => {
    const { select } = renderReview(makeChainRun('retry'), 0)
    expect(screen.getByText('搬运通过')).toBeVisible()
    expect(screen.getByText(/第 2 次尝试通过并入选/)).toBeVisible()
    expect(screen.getByText(/入选：第 2 次尝试/)).toBeVisible()
    expect(screen.getByText(/第 1 次尝试：夹指失载/)).toBeVisible()
    expect(screen.getByText(/承载在 60 ms 丢失/)).toBeVisible()

    const first = screen.getByRole('button', { name: /第 1 次尝试/ })
    const second = screen.getByRole('button', { name: /第 2 次尝试/ })
    expect(first).toHaveAttribute('aria-pressed', 'true')
    expect(second).toHaveAttribute('aria-pressed', 'false')
    expect(within(first).getByText('查看中')).toBeVisible()
    expect(within(first).queryByText('入选')).toBeNull()
    expect(within(second).getByText('入选')).toBeVisible()
    expect(within(second).queryByText('查看中')).toBeNull()

    fireEvent.click(second)
    expect(select).toHaveBeenCalledWith(1)
    expect(first).toHaveAttribute('aria-pressed', 'true')
    expect(second).toHaveAttribute('aria-pressed', 'false')
  })

  it('returns to the first failure after inspecting the second attempt', () => {
    render(<ReviewHarness run={makeChainRun('retry')} />)
    expect(screen.getByText(/第 1 次尝试：夹指失载/)).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: /第 2 次尝试/ }))
    expect(screen.getByText('第 2 次尝试通过')).toBeVisible()
    expect(screen.getByText('本次尝试已由独立采样的观测判定通过并入选。')).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: /第 1 次尝试/ }))
    expect(screen.getByText(/第 1 次尝试：夹指失载/)).toBeVisible()
    expect(screen.getByText(/承载在 60 ms 丢失/)).toBeVisible()
  })

  it('shows the increased grip for the polar retry without moving the selected marker', () => {
    renderReview(polarRun(), 1)
    expect(screen.getByText('第 2 次尝试通过')).toBeVisible()
    expect(screen.getByText('6 N')).toBeVisible()
    expect(screen.getByText(/上次改动：每指夹持力 1 → 6 N/)).toBeVisible()

    const first = screen.getByRole('button', { name: /第 1 次尝试/ })
    const second = screen.getByRole('button', { name: /第 2 次尝试/ })
    expect(within(second).getByText('入选')).toBeVisible()
    expect(within(first).queryByText('入选')).toBeNull()

    fireEvent.click(screen.getByText('上次差异'))
    expect(screen.getByText('每指夹持力 1 → 6 N')).toBeVisible()
    expect(screen.getByText('结构未变')).toBeVisible()
  })

  it('explains a blind run without an attempt selector or a blank box', () => {
    const blindInput = { ...DEFAULT_CHAIN, world: { ...DEFAULT_CHAIN.world, blind: true } }
    const { container } = renderReview(makeChainRun('blind'), 0, blindInput)
    expect(screen.getByText('观测缺失')).toBeVisible()
    expect(screen.getByText(/没有返回可用的观测帧/)).toBeVisible()
    expect(screen.getByText('原因码：missing_observation')).toBeVisible()
    expect(screen.getByText('尝试：0 次')).toBeVisible()
    expect(screen.queryByRole('group', { name: '尝试选择' })).toBeNull()
    expect(container.querySelector('select')).toBeNull()

    fireEvent.click(screen.getByText('标定与探针'))
    expect(screen.getByText(/标定偏移未提供/)).toBeVisible()
    expect(screen.getByText('没有探针记录。')).toBeVisible()
  })

  it('explains an unreachable inventory with measured calibration and no selector', () => {
    const blockedInput = {
      ...DEFAULT_CHAIN,
      resources: { ...DEFAULT_CHAIN.resources, bar_mm: 0, stroke_mm: 0 },
    }
    const { container } = renderReview(makeChainRun('blocked'), 0, blockedInput)
    expect(screen.getByText('资源不可达')).toBeVisible()
    expect(screen.getByText(/现有杆长、行程和铰链无法同时覆盖起点与目标/)).toBeVisible()
    expect(screen.getByText('原因码：unreachable')).toBeVisible()
    expect(screen.getByText('尝试：0 次')).toBeVisible()
    expect(screen.getByText(/标定实测偏移 \[0,0,0\] mm/)).toBeVisible()
    expect(screen.queryByRole('group', { name: '尝试选择' })).toBeNull()
    expect(container.querySelector('select')).toBeNull()

    fireEvent.click(screen.getByText('标定与探针'))
    expect(screen.getByText('[0, 0, 0] mm')).toBeVisible()
    expect(screen.getByText('0.15 mm')).toBeVisible()
    expect(screen.getByText(/探针 1：指令 \[0, -150, 140\]/)).toBeVisible()
  })

  it('keeps a static summary readable when no trajectory was returned', () => {
    const run = makeChainRun('pivot')
    render(<ChainReview input={DEFAULT_CHAIN} result={run.result} active={0} onSelect={() => {}} />)
    expect(screen.getByText('第 1 次尝试通过')).toBeVisible()

    fireEvent.click(screen.getByText('切料与余量'))
    expect(screen.getByText('第 1 杆 170 mm')).toBeVisible()
    expect(screen.getByText('170 / 250 mm')).toBeVisible()
    expect(screen.getByText('无轨迹，未测')).toBeVisible()
    expect(screen.getByText(/未提供轨迹，未核对轴序/)).toBeVisible()
  })

  it('reports a trace with another axis order instead of borrowing it', () => {
    const run = makeChainRun('pivot')
    const broken = { ...run.traces[0]!, axes: ['turn_0', 'z', 'left', 'right'] }
    render(
      <ChainReview
        input={DEFAULT_CHAIN}
        result={run.result}
        traces={[broken]}
        active={0}
        onSelect={() => {}}
      />,
    )
    fireEvent.click(screen.getByText('切料与余量'))
    expect(screen.getByText(/轨迹轴序与机构不符（trace_mismatch）/)).toBeVisible()
    expect(screen.getByText('无法读取')).toBeVisible()
  })

  it('matches a trajectory by attempt id rather than array position', () => {
    const run = makeChainRun('retry')
    render(
      <ChainReview
        input={DEFAULT_CHAIN}
        result={run.result}
        traces={[...run.traces].reverse()}
        active={0}
        onSelect={() => {}}
      />,
    )
    fireEvent.click(screen.getByText('切料与余量'))
    expect(screen.getByText('第 1 杆 170 mm')).toBeVisible()
    expect(screen.getByText('未发现切料、库存或轨迹轴序问题。')).toBeVisible()
  })

  it.each([-1, 5])('keeps the result and selector usable when active=%i is stale', (active) => {
    const { select } = renderReview(makeChainRun('retry'), active)
    expect(screen.getByText('搬运通过')).toBeVisible()
    expect(screen.getByText(/当前查看的尝试不存在/)).toBeVisible()
    expect(screen.getByRole('button', { name: /第 1 次尝试/ })).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: /第 2 次尝试/ }))
    expect(select).toHaveBeenCalledWith(1)
  })

  it('does not mark the last failed attempt as selected when stock is exhausted', () => {
    const run = makeChainRun('retry')
    const first = run.result.attempts[0]!
    const result = {
      ...run.result,
      attempts: [first],
      selected_id: null,
      verdict: 'fail' as const,
      reason: 'exhausted',
    }
    render(
      <ChainReview
        input={DEFAULT_CHAIN}
        result={result}
        traces={[run.traces[0]!]}
        active={0}
        onSelect={() => {}}
      />,
    )
    expect(screen.getByText('库存已耗尽')).toBeVisible()
    expect(screen.getByText(/依据：最后一次尝试/)).toBeVisible()
    const button = screen.getByRole('button', { name: /第 1 次尝试/ })
    expect(within(button).queryByText('入选')).toBeNull()
    expect(within(button).getByText('查看中')).toBeVisible()
  })

  it('states when the selected marker does not identify an attempt', () => {
    const run = makeChainRun('pivot')
    const result = { ...run.result, selected_id: 'ffffffffffffffffffff' }
    render(
      <ChainReview
        input={DEFAULT_CHAIN}
        result={result}
        traces={run.traces}
        active={0}
        onSelect={() => {}}
      />,
    )
    expect(screen.getByText('搬运通过')).toBeVisible()
    expect(screen.getByText('结果标记为通过，但没有可定位的入选尝试。')).toBeVisible()
    expect(screen.getByText('入选标记未指向本次尝试 · 共 1 次尝试')).toBeVisible()
    expect(screen.queryByText('入选')).toBeNull()
  })

  it('keeps the optional sections closed so the scene is not crowded', () => {
    const { container } = renderReview(makeChainRun('retry'), 1)
    const details = [...container.querySelectorAll('details')]
    expect(details).toHaveLength(3)
    expect(details.every((item) => !item.open)).toBe(true)
  })

  it.each(['code', 'work'])('uses the same review projection in %s', (mode) => {
    const run = makeChainRun('retry')
    render(
      <div data-mode={mode}>
        <ChainReview
          input={DEFAULT_CHAIN}
          result={run.result}
          traces={run.traces}
          active={0}
          onSelect={() => {}}
        />
      </div>,
    )
    expect(screen.getByText('搬运通过')).toBeVisible()
    expect(screen.getByText(/第 1 次尝试：夹指失载/)).toBeVisible()
  })
})
