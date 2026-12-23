// Panel-level checks for the single synthesis side screen. The hook owns the
// request lifecycle; these tests prove the panel composes the measured scene,
// the adjacent timeline, the inspector and the on-demand signals without
// inventing a scene for a blind or unreachable run.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ToolPackageHealth } from '../../../services-host/methods'
import type { ToolPlatformState } from '../../../tooling/use-tool-platform-state'
import { runChain } from './client'
import ChainPanel from './ChainPanel'
import { makeChainRun } from './fixtures.test-support'
import { DEFAULT_CHAIN, type ChainRun } from './types'

vi.mock('./client', async importOriginal => {
  const actual = await importOriginal<typeof import('./client')>()
  return { ...actual, runChain: vi.fn() }
})

const call = vi.mocked(runChain)

function packageHealth(): ToolPackageHealth {
  return {
    id: 'physical-design',
    version: '0.2.0',
    displayName: '机械臂设计与验证',
    serverName: 'trylo-body',
    builtIn: true,
    available: true,
    state: 'installed',
    adoption: 'trial',
    expectedTools: ['screen_arm', 'simulate_body', 'study_bodies', 'synthesize_body'],
    checkedAt: 0,
    autoUpdate: false,
    protocol: 'not-checked',
    detail: '',
    reportedVersion: null,
    versionMatches: null,
  }
}

function platform(overrides: Partial<ToolPlatformState> = {}): ToolPlatformState {
  const pkg = packageHealth()
  return {
    serviceHealth: 'ready',
    packages: [pkg],
    byId: { [pkg.id]: pkg },
    actions: {},
    loading: false,
    transportError: null,
    refresh: vi.fn(),
    install: vi.fn(),
    installBrowser: vi.fn(),
    uninstall: vi.fn(),
    ...overrides,
  }
}

// The retry record is extended to the real unload instant while keeping one
// legal sample every 10 ms. The old attempt's last structure is deliberately
// kept by the fixture so a stale selection is visible.
function extend(traces: ChainRun['traces'], samples: number) {
  for (const trace of traces) {
    const previous = trace.frames
    trace.frames = Array.from({ length: samples }, (_, index) => {
      const base = previous[index] ?? previous.at(-1)!
      return {
        ...base,
        t_ms: index * 10,
        touch: index < 508 ? base.touch : false,
        finger_n: index < 508 ? [...base.finger_n] : [0, 0],
        contact_n: index < 508 ? base.contact_n : 0,
      }
    })
  }
}

function retryRun(): ChainRun {
  const run = makeChainRun('retry')
  extend(run.traces.slice(0, 1), 658)
  run.result.attempts[0]!.metrics = {
    ...run.result.attempts[0]!.metrics,
    samples: 658,
    unloaded_at_ms: 5080,
  }
  extend(run.traces.slice(1), 721)
  run.result.attempts[1]!.metrics = { ...run.result.attempts[1]!.metrics, samples: 721 }
  return run
}

async function submit() {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '运行仿真' }))
    await Promise.resolve()
  })
}

afterEach(() => {
  cleanup()
  call.mockReset()
  document.documentElement.removeAttribute('data-theme')
  document.documentElement.removeAttribute('data-mode')
})

describe('ChainPanel', () => {
  it('opens on the default input with a clear next step and no measured scene', () => {
    const { container } = render(<ChainPanel seed={{ input: DEFAULT_CHAIN }} platform={platform()} />)

    expect(container.querySelector('.physical-chain')).toHaveAttribute('data-state', 'idle')
    expect(screen.getByText('尚未运行')).toBeInTheDocument()
    expect(screen.getByText(/默认参数不会伪造机构/)).toBeInTheDocument()
    expect(screen.getByText(/确认下方默认输入/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '运行仿真' })).toBeEnabled()
    expect(container.querySelector('svg.physical-scene__model')).toBeNull()
    expect(screen.getAllByText('默认输入').length).toBeGreaterThan(0)
    expect(call).not.toHaveBeenCalled()
  })

  it('shows read-only history without calculating and only runs on an explicit action', async () => {
    const recorded = makeChainRun('retry').result
    const { container } = render(
      <ChainPanel seed={{ input: DEFAULT_CHAIN, recorded }} platform={platform()} />,
    )

    expect(container.querySelector('.physical-chain')).toHaveAttribute('data-state', 'history')
    expect(screen.getByText('历史记录只有摘要')).toBeInTheDocument()
    expect(container.querySelector('svg.physical-scene__model')).toBeNull()
    expect(call).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /第 1 次尝试/ }))
    expect(screen.getByText('正在查看')).toBeInTheDocument()
    expect(call).not.toHaveBeenCalled()

    call.mockResolvedValue(retryRun())
    fireEvent.click(screen.getByRole('button', { name: '按历史输入重算' }))
    await screen.findByText(/本次重算/)

    expect(call).toHaveBeenCalledTimes(1)
    expect(call.mock.calls[0]![0]).toEqual(DEFAULT_CHAIN)
    expect(container.querySelector('.physical-chain')).toHaveAttribute('data-state', 'result')
  })

  it('jumps from the old retry attempt to its unload and then shows the new structure', async () => {
    call.mockResolvedValue(retryRun())
    const { container } = render(<ChainPanel seed={{ input: DEFAULT_CHAIN }} platform={platform()} />)

    await submit()
    await screen.findByText(/本次重算/)

    expect(call.mock.calls[0]![0]).toEqual(DEFAULT_CHAIN)
    expect(container.querySelector('svg.physical-scene__model')).toBeTruthy()
    expect(screen.getByText(/1 杆 70 mm · 伸缩 100 mm/)).toBeInTheDocument()
    expect(screen.getByText(/0\.00 \/ 7\.20 s/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /第 1 次尝试/ }))
    expect(screen.getByRole('button', { name: /第 1 次尝试.*查看中/ })).toBeInTheDocument()
    expect(screen.getAllByText(/1 杆 170 mm/).length).toBeGreaterThan(0)
    expect(screen.getByText(/0\.00 \/ 6\.57 s/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '定位到失载，5.08 秒' }))
    expect(screen.getByText(/5\.08 \/ 6\.57 s/)).toBeInTheDocument()
    expect(container.querySelector('svg.physical-scene__model [data-part="block"]')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /第 2 次尝试/ }))
    expect(screen.getByText(/1 杆 70 mm · 伸缩 100 mm/)).toBeInTheDocument()
    expect(screen.getByText(/0\.00 \/ 7\.20 s/)).toBeInTheDocument()
  })

  it.each([
    ['blind', '观测缺失', /关闭盲测/],
    ['blocked', '资源不可达', /补充杆长/],
  ] as const)('never draws a fake scene for a %s run without attempts', async (kind, title, hint) => {
    const recorded = makeChainRun(kind).result
    const { container } = render(
      <ChainPanel seed={{ input: DEFAULT_CHAIN, recorded }} platform={platform()} />,
    )

    expect(container.querySelector('.physical-chain')).toHaveAttribute('data-state', 'history')
    expect(container.querySelector('svg.physical-scene__model')).toBeNull()
    expect(screen.getAllByText(title).length).toBeGreaterThan(0)
    expect(screen.getByText(hint)).toBeInTheDocument()

    call.mockResolvedValue(makeChainRun(kind))
    fireEvent.click(screen.getByRole('button', { name: '按历史输入重算' }))
    await waitFor(() =>
      expect(container.querySelector('.physical-chain')).toHaveAttribute('data-state', 'empty'),
    )

    expect(container.querySelector('svg.physical-scene__model')).toBeNull()
    expect(container.querySelector('canvas')).toBeNull()
    expect(screen.getAllByText(title).length).toBeGreaterThan(0)
    expect(screen.getByText(/没有生成任何尝试/)).toBeInTheDocument()
  })

  it('keeps the old selection out of the conclusion while running and after cancellation', async () => {
    const recorded = makeChainRun('retry').result
    let signal: AbortSignal | undefined
    call.mockImplementation((_input, nextSignal) => {
      signal = nextSignal
      return new Promise<ChainRun>(() => undefined)
    })
    const { container } = render(
      <ChainPanel seed={{ input: DEFAULT_CHAIN, recorded }} platform={platform()} />,
    )

    fireEvent.click(screen.getByRole('button', { name: '运行仿真' }))
    expect(container.querySelector('.physical-chain')).toHaveAttribute('data-state', 'running')
    expect(screen.getByText(/正在按库存选型/)).toBeInTheDocument()
    expect(container.querySelector('[data-source="run"]')).toBeNull()
    expect(screen.getByText(/不代表本次重算/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '停止本次运行' }))
    await waitFor(() =>
      expect(container.querySelector('.physical-chain')).toHaveAttribute('data-state', 'error'),
    )

    expect(signal?.aborted).toBe(true)
    expect(screen.getByText('已停止本次运行。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新运行' })).toBeInTheDocument()
    expect(container.querySelector('[data-source="run"]')).toBeNull()
  })

  it('turns a missing tool service into a disabled run with a recheck action', () => {
    const refresh = vi.fn().mockResolvedValue(undefined)
    render(
      <ChainPanel
        seed={{ input: DEFAULT_CHAIN }}
        platform={platform({ serviceHealth: 'stopped', refresh })}
      />,
    )

    expect(screen.getAllByText('工具服务尚未连接。').length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: '运行仿真' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: '重新检测' }))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('reports a service failure as a retryable panel error', async () => {
    call.mockRejectedValue(new Error('runtime_unavailable down'))
    const { container } = render(<ChainPanel seed={{ input: DEFAULT_CHAIN }} platform={platform()} />)

    await submit()
    await screen.findByText('仿真环境不可用')

    expect(container.querySelector('.physical-chain')).toHaveAttribute('data-state', 'error')
    expect(screen.getByText('runtime_unavailable down')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(call).toHaveBeenCalledTimes(2))
  })

  it('does not borrow another attempt when the selected result has no trace', async () => {
    const run = makeChainRun('linear')
    run.traces = []
    call.mockResolvedValue(run)
    const { container } = render(<ChainPanel seed={{ input: DEFAULT_CHAIN }} platform={platform()} />)

    await submit()
    await screen.findByText('本次没有可回放的轨迹')

    expect(container.querySelector('.physical-chain')).toHaveAttribute('data-state', 'missing-trace')
    expect(container.querySelector('svg.physical-scene__model')).toBeNull()
    expect(container.querySelector('canvas')).toBeNull()
    expect(screen.getByText(/轨迹缺失时不借用其它尝试/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重算生成回放' })).toBeInTheDocument()
  })

  it('keeps the frame cursor across a theme and narrow-width change', async () => {
    call.mockResolvedValue(retryRun())
    const { container } = render(<ChainPanel seed={{ input: DEFAULT_CHAIN }} platform={platform()} />)

    await submit()
    await screen.findByText(/本次重算/)

    const next = screen.getByRole('button', { name: '下一帧' })
    fireEvent.click(next)
    fireEvent.click(next)
    fireEvent.click(next)
    const points = container
      .querySelector('svg.physical-scene__model [data-part="block"]')
      ?.getAttribute('points')
    expect(screen.getByText(/0\.03 \/ 7\.20 s/)).toBeInTheDocument()

    document.documentElement.dataset.theme = 'dark'
    document.documentElement.dataset.mode = 'work'
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 320 })
    fireEvent(window, new Event('resize'))

    expect(screen.getByText(/0\.03 \/ 7\.20 s/)).toBeInTheDocument()
    expect(
      container.querySelector('svg.physical-scene__model [data-part="block"]')?.getAttribute('points'),
    ).toBe(points)
  })

  it('hands focus to the parameter summary when a finished run collapses the form', async () => {
    call.mockResolvedValue(makeChainRun('linear'))
    render(<ChainPanel seed={{ input: DEFAULT_CHAIN }} platform={platform()} />)

    const run = screen.getByRole('button', { name: '运行仿真' })
    run.focus()
    expect(document.activeElement).toBe(run)

    await submit()
    await screen.findByText(/本次重算/)

    const summary = document.querySelector(
      'details[data-section="parameters"] > summary',
    )
    expect(summary).not.toBeNull()
    expect(document.activeElement).toBe(summary)
    expect(document.activeElement).not.toBe(document.body)
  })

  it('recovers focus when the busy submit already dropped it to <body>', async () => {
    let release!: (run: ChainRun) => void
    call.mockReturnValue(new Promise<ChainRun>(resolve => { release = resolve }))
    render(<ChainPanel seed={{ input: DEFAULT_CHAIN }} platform={platform()} />)

    const run = screen.getByRole('button', { name: '运行仿真' })
    run.focus()
    await act(async () => {
      fireEvent.click(run)
      await Promise.resolve()
    })
    expect(call).toHaveBeenCalled()

    // Chromium blurs a control it disables; jsdom keeps focus and refuses to
    // blur a disabled node, so reproduce the WebView state by hand.
    const busy = document.activeElement as HTMLButtonElement | null
    if (busy) {
      busy.disabled = false
      busy.blur()
      busy.disabled = true
    }
    expect(document.activeElement).toBe(document.body)

    await act(async () => {
      release(makeChainRun('linear'))
      await Promise.resolve()
    })
    await screen.findByText(/本次重算/)

    const summary = document.querySelector(
      'details[data-section="parameters"] > summary',
    )
    expect(document.activeElement).toBe(summary)
  })

  it('aborts the live request when the panel is unmounted', () => {
    let signal: AbortSignal | undefined
    call.mockImplementation((_input, nextSignal) => {
      signal = nextSignal
      return new Promise<ChainRun>(() => undefined)
    })
    const { container, unmount } = render(
      <ChainPanel seed={{ input: DEFAULT_CHAIN }} platform={platform()} />,
    )

    fireEvent.click(screen.getByRole('button', { name: '运行仿真' }))
    expect(container.querySelector('.physical-chain')).toHaveAttribute('data-state', 'running')

    unmount()
    expect(signal?.aborted).toBe(true)
  })

  it.each(['code', 'work'] as const)('keeps one shared composition in %s mode', async mode => {
    document.documentElement.dataset.mode = mode
    call.mockResolvedValue(makeChainRun('linear'))
    const { container } = render(<ChainPanel seed={{ input: DEFAULT_CHAIN }} platform={platform()} />)

    await submit()
    await screen.findByText(/本次重算/)

    expect(container.querySelector('svg.physical-scene__model')).toBeTruthy()
    expect(screen.getByText(/直轨 250 mm/)).toBeInTheDocument()
    expect(container.querySelectorAll('details[data-section]').length).toBeGreaterThan(1)
  })

  it('keeps both source labels after a rerun and never presents history as the new conclusion', async () => {
    const recorded = makeChainRun('retry').result
    call.mockResolvedValue(makeChainRun('linear'))
    const { container } = render(
      <ChainPanel seed={{ input: DEFAULT_CHAIN, recorded }} platform={platform()} />,
    )

    fireEvent.click(screen.getByRole('button', { name: '按历史输入重算' }))
    await screen.findByText(/本次重算/)

    expect(container.querySelector('[data-source="run"]')).toHaveTextContent('本次重算 · 搬运通过')
    expect(container.querySelector('[data-source="recorded"]')).toHaveTextContent(
      '历史记录 · 搬运通过',
    )
    expect(screen.getByText(/不代表本次重算/)).toBeInTheDocument()
    expect(screen.getByText(/直轨 250 mm/)).toBeInTheDocument()
    expect(screen.queryByText(/1 杆 170 mm/)).toBeNull()
  })
})
