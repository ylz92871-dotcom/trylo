// WP-36 wiring: both tool-settings surfaces open the shared synthesis panel in
// the existing right rail. The panel owns its request; this suite proves the
// host keeps one running design across repeat opens, cancels only the covered
// request on file/return/scope/approval changes, and never mixes the old
// manual cache into a synthesized body.
import { useState } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { LeftRailToolsPane } from '../../app-shell/LeftRailToolsPane'
import { RightRail } from '../../app-shell/RightRail'
import { WorkToolsSettings } from '../../app-shell/WorkToolsSettings'
import { DEFAULT_EXPERIMENT } from '../types'
import { SimulationLauncher } from '../SimulationLauncher'
import { PhysicalPreviewContext, usePhysicalPreview } from '../physical-preview'
import { runChain } from './client'
import ChainPanel from './ChainPanel'
import { makeChainRun } from './fixtures.test-support'
import { DEFAULT_CHAIN, type ChainRun } from './types'
import type { ToolPackageHealth } from '../../../services-host/methods'
import type { ToolPlatformState } from '../../../tooling/use-tool-platform-state'

vi.mock('./client', async importOriginal => {
  const actual = await importOriginal<typeof import('./client')>()
  return { ...actual, runChain: vi.fn() }
})
vi.mock('../simulation-client', () => ({ runSimulation: vi.fn() }))

const call = vi.mocked(runChain)

beforeAll(async () => { await import('../SimulationDialog') })
afterEach(() => {
  cleanup()
  call.mockReset()
  document.documentElement.removeAttribute('data-theme')
  document.documentElement.removeAttribute('data-mode')
})

function packageHealth(): ToolPackageHealth {
  return {
    id: 'physical-design', version: '0.2.0', displayName: '机械臂设计与验证',
    serverName: 'trylo-body', builtIn: true, available: true, state: 'installed', adoption: 'trial',
    expectedTools: ['simulate_body', 'synthesize_body'], checkedAt: 0, autoUpdate: false,
    protocol: 'not-checked', detail: '', reportedVersion: null, versionMatches: null,
  }
}

function platform(): ToolPlatformState {
  const pkg = packageHealth()
  return {
    serviceHealth: 'ready', packages: [pkg], byId: { [pkg.id]: pkg }, loading: false,
    actions: {}, transportError: null, refresh: vi.fn(), install: vi.fn(),
    installBrowser: vi.fn(), uninstall: vi.fn(),
  }
}

function Host({ surface, scope, file = null, blocked = false }:
  { surface: 'code' | 'work'; scope: string; file?: string | null; blocked?: boolean }) {
  const [visible, setVisible] = useState(!!file)
  const dock = usePhysicalPreview({
    scope, previewKey: file, visible, blocked, platform: platform(), reveal: () => setVisible(true),
  })
  return (
    <PhysicalPreviewContext.Provider value={dock.open}>
      {surface === 'code'
        ? <LeftRailToolsPane toolPlatform={platform()} workCad={false} />
        : <WorkToolsSettings platform={platform()} />}
      <RightRail root={null} open={visible}
        preview={file && <input aria-label="原文件" defaultValue={file} key={file} />}
        inspection={dock.inspection} previewKey={dock.key ?? file}
        onClose={() => setVisible(false)} onExpandPreview={dock.toggleExpanded} expandedPreview={dock.expanded} />
    </PhysicalPreviewContext.Provider>
  )
}

function History() {
  const [visible, setVisible] = useState(false)
  const dock = usePhysicalPreview({
    scope: 'code:s1', previewKey: null, visible, blocked: false, platform: platform(), reveal: () => setVisible(true),
  })
  return (
    <PhysicalPreviewContext.Provider value={dock.open}>
      <SimulationLauncher initial={DEFAULT_EXPERIMENT} />
      <RightRail root={null} open={visible} inspection={dock.inspection} previewKey={dock.key}
        onClose={() => setVisible(false)} />
    </PhysicalPreviewContext.Provider>
  )
}

async function openChain() {
  const entry = screen.getByRole('button', { name: '从零件设计身体' })
  expect(entry).toBeEnabled()
  expect(screen.queryByRole('note')).toBeNull()
  fireEvent.click(entry)
  return screen.findByRole('region', { name: '身体合成与回放' }, { timeout: 4000 })
}

function startChain(panel: HTMLElement) {
  let signal: AbortSignal | undefined
  call.mockImplementationOnce((_input, next) => { signal = next; return new Promise<ChainRun>(() => undefined) })
  fireEvent.click(within(panel).getByRole('button', { name: '运行仿真' }))
  if (!signal) throw new Error('runChain was not called')
  return signal
}

describe.each(['code', 'work'] as const)('%s tool settings entry', surface => {
  it('opens the shared synthesis panel in the existing preview rail, not a dialog', async () => {
    render(<Host surface={surface} scope={`${surface}:s1`} />)
    const panel = await openChain()

    expect(panel).toHaveAttribute('data-state', 'idle')
    expect(screen.getByRole('tabpanel', { name: '预览' })).toContainElement(panel)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(within(panel).getByText('尚未运行')).toBeVisible()
    expect(screen.getByRole('button', { name: '打开搬运仿真' })).toBeVisible()
    expect(call).not.toHaveBeenCalled()
  })
})

it('keeps one running design when the entry is clicked again', async () => {
  render(<Host surface="code" scope="code:s1" />)
  const panel = await openChain()
  const signal = startChain(panel)
  expect(panel).toHaveAttribute('data-state', 'running')

  fireEvent.click(screen.getByRole('button', { name: '从零件设计身体' }))
  expect(call).toHaveBeenCalledTimes(1)
  expect(signal.aborted).toBe(false)
  expect(screen.getByRole('region', { name: '身体合成与回放' })).toBe(panel)
  expect(within(panel).getByRole('button', { name: '停止本次运行' })).toBeVisible()
})

it('shows an actual measured run inside the shared panel', async () => {
  call.mockResolvedValueOnce(makeChainRun('linear'))
  render(<Host surface="work" scope="work:s1" />)
  const panel = await openChain()
  fireEvent.click(within(panel).getByRole('button', { name: '运行仿真' }))
  expect(await within(panel).findByText(/本次重算/)).toBeVisible()
  expect(panel).toHaveAttribute('data-state', 'result')
  expect(panel.querySelector('svg.physical-scene__model')).toBeTruthy()
  expect(call).toHaveBeenCalledWith(DEFAULT_CHAIN, expect.any(AbortSignal))
})

it('keeps a no-attempt boundary without drawing a substitute scene', async () => {
  call.mockResolvedValueOnce(makeChainRun('blocked'))
  render(<Host surface="work" scope="work:s1" />)
  expect(await openChain()).toHaveAttribute('data-state', 'idle')
  fireEvent.click(screen.getByRole('button', { name: '运行仿真' }))
  await waitFor(() => expect(screen.getByRole('region', { name: '身体合成与回放' }))
    .toHaveAttribute('data-state', 'empty'), { timeout: 4000 })
  const panel = screen.getByRole('region', { name: '身体合成与回放' })
  expect(panel.querySelector('svg.physical-scene__model')).toBeNull()
  expect(within(panel).getByText(/没有生成任何尝试/)).toBeVisible()
})

it('reports a host failure in place with a retry action', async () => {
  call.mockRejectedValueOnce(new Error('runtime_unavailable down'))
  render(<Host surface="work" scope="work:s1" />)
  const panel = await openChain()
  fireEvent.click(within(panel).getByRole('button', { name: '运行仿真' }))
  expect(await within(panel).findByText('仿真环境不可用')).toBeVisible()
  expect(panel).toHaveAttribute('data-state', 'error')
  expect(within(panel).getByRole('button', { name: '重试' })).toBeVisible()
})

it('cancels only the covered design on a file, return or scope change', async () => {
  const app = render(<Host surface="code" scope="code:s1" file="one" />)
  const first = startChain(await openChain())
  app.rerender(<Host surface="code" scope="code:s1" file="two" />)
  expect(first.aborted).toBe(true)
  expect(screen.queryByRole('region', { name: '身体合成与回放' })).toBeNull()

  const second = startChain(await openChain())
  fireEvent.click(screen.getByRole('button', { name: '返回上个预览' }))
  expect(second.aborted).toBe(true)
  expect(screen.getByDisplayValue('two')).toBeVisible()

  const third = startChain(await openChain())
  app.rerender(<Host surface="code" scope="code:s2" file="two" />)
  expect(third.aborted).toBe(true)
  expect(screen.queryByRole('region', { name: '身体合成与回放' })).toBeNull()

  const fourth = startChain(await openChain())
  app.rerender(<Host surface="work" scope="work:s1" file="two" />)
  expect(fourth.aborted).toBe(true)
  expect(screen.queryByRole('region', { name: '身体合成与回放' })).toBeNull()
})

it('drops the design on approval and closure, and reopens on a fresh idle panel', async () => {
  const app = render(<Host surface="work" scope="work:s1" />)
  const first = startChain(await openChain())
  app.rerender(<Host surface="work" scope="work:s1" blocked />)
  expect(first.aborted).toBe(true)
  expect(screen.queryByRole('region', { name: '身体合成与回放' })).toBeNull()

  app.rerender(<Host surface="work" scope="work:s1" />)
  const reopened = await openChain()
  expect(reopened).toHaveAttribute('data-state', 'idle')
  const second = startChain(reopened)
  fireEvent.click(screen.getByRole('button', { name: '收起面板' }))
  expect(second.aborted).toBe(true)

  const fresh = await openChain()
  expect(fresh).toHaveAttribute('data-state', 'idle')
  expect(call).toHaveBeenCalledTimes(2)
})

it('reuses the shared expand and leaves it on Escape without remounting', async () => {
  render(<Host surface="work" scope="work:s1" file="one" />)
  const panel = await openChain()
  const signal = startChain(panel)
  fireEvent.click(screen.getByLabelText('放大预览'))
  expect(screen.getByLabelText('恢复侧栏')).toBeVisible()
  expect(screen.getByRole('region', { name: '身体合成与回放' })).toBe(panel)
  fireEvent.keyDown(screen.getByLabelText('恢复侧栏'), { key: 'Escape' })
  expect(screen.getByLabelText('放大预览')).toBeVisible()
  expect(screen.getByRole('region', { name: '身体合成与回放' })).toBe(panel)
  expect(signal.aborted).toBe(false)
})

it('keeps the old manual cache separate from the synthesis input and per scope', async () => {
  const app = render(<Host surface="code" scope="code:s1" />)
  fireEvent.click(screen.getByRole('button', { name: '打开搬运仿真' }))
  const manual = within(await screen.findByRole('region', { name: '搬运仿真' }))
  fireEvent.click(manual.getByRole('button', { name: '参数' }))
  fireEvent.change(manual.getByLabelText('起点 X (mm)'), { target: { value: '-107' } })

  fireEvent.click(screen.getByRole('tab', { name: '文件' }))
  const chain = await openChain()
  expect(chain).toHaveAttribute('data-state', 'idle')
  call.mockResolvedValueOnce(makeChainRun('linear'))
  fireEvent.click(within(chain).getByRole('button', { name: '运行仿真' }))
  await within(chain).findByText(/本次重算/)
  expect(call.mock.calls[0]![0]).toEqual(DEFAULT_CHAIN)
  expect(call.mock.calls[0]![0].task.start_mm).toEqual([-80, 0])

  fireEvent.click(screen.getByRole('tab', { name: '文件' }))
  fireEvent.click(screen.getByRole('button', { name: '打开搬运仿真' }))
  const again = within(await screen.findByRole('region', { name: '搬运仿真' }))
  fireEvent.click(again.getByRole('button', { name: '参数' }))
  expect(again.getByLabelText('起点 X (mm)')).toHaveValue(-107)

  app.rerender(<Host surface="work" scope="work:s1" />)
  fireEvent.click(screen.getByRole('button', { name: '打开搬运仿真' }))
  const scoped = within(await screen.findByRole('region', { name: '搬运仿真' }))
  fireEvent.click(scoped.getByRole('button', { name: '参数' }))
  expect(scoped.getByLabelText('起点 X (mm)')).toHaveValue(-80)
})

it('keeps the recorded conversation entry to its single preview action', async () => {
  render(<History />)
  expect(screen.queryByRole('button', { name: '从零件设计身体' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '在侧栏预览' }))
  expect(await screen.findByRole('region', { name: '搬运仿真' })).toBeVisible()
  expect(screen.queryByRole('region', { name: '身体合成与回放' })).toBeNull()
})

it('explains the missing preview host and leaves the old dialog usable', async () => {
  render(<SimulationLauncher platform={platform()} />)
  expect(screen.getByRole('button', { name: '从零件设计身体' })).toBeDisabled()
  expect(screen.getByRole('note')).toHaveTextContent('没有预览栏')
  fireEvent.click(screen.getByRole('button', { name: '打开搬运仿真' }))
  expect(await screen.findByRole('dialog', { name: '搬运仿真' })).toBeVisible()
})

it('imports the real panel without a circular default', () => {
  expect(ChainPanel).toBeTypeOf('function')
})
