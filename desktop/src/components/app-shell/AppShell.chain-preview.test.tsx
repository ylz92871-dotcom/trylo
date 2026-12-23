// WP-39 cross-mode interaction regression. The real AppShell, the shared tool
// launcher, the preview slot and the production chain panel stay mounted; only
// native I/O is replaced by a controllable Service Host transport.
import { useState, type ReactNode } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { loadSettings } from '../../settings/settings-store'
import type { ToolPlatformState } from '../../tooling/use-tool-platform-state'
import type { ToolMessage } from '../chat/types'
import { withBodyResults } from '../physical-design/BodyToolResult'
import { runSimulation } from '../physical-design/simulation-client'
import { makeChainRun } from '../physical-design/synthesis/fixtures.test-support'
import { DEFAULT_CHAIN, type ChainInput, type ChainRun } from '../physical-design/synthesis/types'
import { AppShell, type AppShellProps } from './AppShell'

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }))
const openFile = vi.hoisted(() => vi.fn(async () => undefined))

vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: native.listen }))
vi.mock('../../host-adapter/tauri-detect', () => ({ isTauri: () => true }))
vi.mock('../../host-adapter/computer-preview-window', () => ({
  onComputerPreviewClosed: async () => () => {},
  publishComputerPreview: async () => {},
}))
vi.mock('../work/tryloHostAdapter', () => ({ createTryloHostAdapter: () => ({ openFile }) }))
vi.mock('../physical-design/simulation-client', async importOriginal => {
  const actual = await importOriginal<typeof import('../physical-design/simulation-client')>()
  return { ...actual, runSimulation: vi.fn() }
})
vi.mock('../../monaco-init', () => ({}))
vi.mock('../preview/CodePreview', () => ({
  CodePreview: ({ content }: { content: string }) => <pre>{content}</pre>,
}))

class ResizeFixture {
  observe(): void {}
  disconnect(): void {}
}

beforeAll(async () => {
  await import('../physical-design/SimulationDialog')
  await import('../physical-design/synthesis/ChainPanel')
})
beforeEach(() => { vi.stubGlobal('ResizeObserver', ResizeFixture) })
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

const noop = () => {}
const pkg = {
  id: 'physical-design', displayName: '机械臂设计与验证', version: '0.2.0',
  serverName: 'trylo-body', builtIn: true, available: true, state: 'installed', adoption: 'trial',
  expectedTools: ['simulate_body', 'synthesize_body'], checkedAt: 0, autoUpdate: false,
  protocol: 'not-checked', detail: '', reportedVersion: null, versionMatches: null,
} as const
const platform: ToolPlatformState = {
  serviceHealth: 'ready', packages: [pkg], byId: { [pkg.id]: pkg }, loading: false,
  actions: {}, transportError: null, refresh: vi.fn(), install: vi.fn(), installBrowser: vi.fn(), uninstall: vi.fn(),
}

interface SentFrame {
  id: string
  method: string
  params: { requestId?: string; mode?: string; experiment?: ChainInput }
}

// The local Service Host stand-in keeps the real client correlation, lifetime
// and cancellation paths intact without starting a native process.
function transport() {
  const listeners = new Set<(value: { payload: string }) => void>()
  const sent: SentFrame[] = []

  native.listen.mockImplementation(async (event: string, cb: (value: { payload: string }) => void) => {
    expect(event).toBe('servicehost://frame')
    listeners.add(cb)
    return () => listeners.delete(cb)
  })
  native.invoke.mockImplementation(async (name: string, args?: { frame?: string }) => {
    if (name !== 'servicehost_send' || !args?.frame) return undefined
    sent.push(JSON.parse(args.frame) as SentFrame)
  })

  function receive(message: object) {
    for (const listener of listeners) listener({ payload: JSON.stringify({ version: 1, ...message }) })
  }

  return {
    sent,
    listeners,
    runs: () => sent.filter(frame => frame.method === 'tooling.simulateBody'),
    cancels: () => sent.filter(frame => frame.method === 'tooling.cancelBodySimulation'),
    reply: (id: string, result: unknown) => receive({ type: 'response', id, ok: true, result }),
    part: (requestId: string, index: number, text: string) =>
      receive({ type: 'event', topic: 'tooling.bodySimulationPart', payload: { requestId, index, text } }),
  }
}

function wire<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function split(text: string, count: number): string[] {
  const size = Math.ceil(text.length / count)
  return Array.from({ length: count }, (_, index) => text.slice(index * size, (index + 1) * size))
    .filter(part => part.length > 0)
}

function complete(io: ReturnType<typeof transport>, request: SentFrame, run: ChainRun, count: number) {
  const text = JSON.stringify(wire(run))
  const parts = split(text, count)
  expect(parts.length).toBeGreaterThan(1)
  for (const [index, part] of parts.entries()) io.part(request.params.requestId!, index, part)
  io.reply(request.id, { parts: parts.length })
}

type ShellProps = Pick<AppShellProps, 'topMode' | 'activeSessionId' | 'peekFile'> & { children?: ReactNode }

function Shell({ children, ...props }: ShellProps) {
  const [railOpen, setRailOpen] = useState(!!props.peekFile)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settings] = useState(() => ({ ...loadSettings(), workBrowserDebug: false }))
  return (
    <AppShell
      {...props}
      workspaces={[{ id: 'project', name: 'Project', root: 'D:/task' }]}
      currentWorkspaceId="project" sessions={[]} runningSessionIds={new Set()}
      leftRailCollapsed={false} onToggleLeftRail={noop} onSwitchWorkspace={noop}
      onOpenFolder={noop} onCloseWorkspace={noop} onSelectSession={noop} onNewSession={noop}
      onDeleteSession={noop} onRenameSession={noop} onArchiveSession={noop} onUnarchiveSession={noop}
      fileTreeRoot={null} previewRoot="D:/task" onClosePeek={noop}
      rightRailOpen={railOpen} onToggleRightRail={() => setRailOpen(value => !value)}
      leftWidth={304} rightWidth={480} onLeftWidthChange={noop} onRightWidthChange={noop}
      settings={settings} settingsOpen={settingsOpen} onSettingsOpenChange={setSettingsOpen}
      onSettingsSave={noop} remotePairingOpen={false} onRemotePairingOpenChange={noop}
      toolPlatform={platform}
    >
      {children ?? <div>Conversation</div>}
    </AppShell>
  )
}

function showTools() {
  if (!screen.queryByRole('searchbox', { name: '搜索工具' })) {
    fireEvent.click(screen.getByRole('button', { name: '工具与技能' }))
  }
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索工具' }), {
    target: { value: 'simulate_body' },
  })
}

async function launch(button: HTMLElement) {
  await act(async () => {
    fireEvent.click(button)
    await vi.dynamicImportSettled()
  })
}

async function openChain() {
  await launch(await screen.findByRole('button', { name: '从零件设计身体' }))
  const panel = await screen.findByRole('region', { name: '身体合成与回放' })
  expect(screen.getByRole('tabpanel', { name: '预览' })).toContainElement(panel)
  expect(screen.queryByRole('dialog')).toBeNull()
  return within(panel)
}

async function openOldSimulation() {
  await launch(screen.getByRole('button', { name: '打开搬运仿真' }))
  const panel = await screen.findByRole('region', { name: '搬运仿真' })
  expect(screen.getByRole('tabpanel', { name: '预览' })).toContainElement(panel)
  return within(panel)
}

async function startChain(io: ReturnType<typeof transport>, panel: ReturnType<typeof within>, count = 1) {
  await act(async () => {
    fireEvent.click(panel.getByRole('button', { name: '运行仿真' }))
    await Promise.resolve()
  })
  await waitFor(() => expect(io.runs()).toHaveLength(count))
  return io.runs()[count - 1]!
}

const recorded = makeChainRun('retry').result
const conversation: ToolMessage = {
  kind: 'tool', role: 'assistant', id: 'chain-row', createdAt: 1, status: 'done',
  summary: '已完成身体合成',
  tool: 'mcp__trylo-body__synthesize_body',
  input: { task: { start_mm: [-80, 0], target_mm: [80, 0] } },
  outputText: JSON.stringify(recorded),
}

describe.each(['code', 'work'] as const)('%s chain preview in AppShell', mode => {
  const identity = { topMode: mode, activeSessionId: mode + '-one' }

  it('opens from the tool directory, completes a chunked run and reopens without stale state', async () => {
    const io = transport()
    render(<Shell {...identity} />)
    showTools()

    const panel = await openChain()
    expect(panel.getByText('身体合成')).toBeVisible()
    expect(panel.getByText('尚未运行')).toBeVisible()

    const request = await startChain(io, panel)
    expect(request.params).toMatchObject({ mode: 'synthesis', experiment: DEFAULT_CHAIN })
    complete(io, request, makeChainRun('retry'), 3)
    await waitFor(() =>
      expect(panel.getByText(/本次重算/)).toBeVisible(),
    )
    expect(panel.getByText(/入选：第 2 次尝试/)).toBeVisible()

    // Close and reopen from the same entry. The old conclusion must not leak
    // into the new mount, and no request is replayed just by opening.
    fireEvent.click(screen.getByRole('button', { name: '收起面板' }))
    expect(screen.queryByRole('region', { name: '身体合成与回放' })).toBeNull()
    const reopened = await openChain()
    expect(reopened.getByText('尚未运行')).toBeVisible()
    expect(reopened.queryByText(/本次重算/)).toBeNull()
    expect(io.runs()).toHaveLength(1)
  })

  it('keeps a live run on a repeated entry and cancels it only when the preview returns', async () => {
    const io = transport()
    render(<Shell {...identity} />)
    showTools()

    const panel = await openChain()
    const request = await startChain(io, panel)
    expect(panel.getByRole('button', { name: '停止本次运行' })).toBeVisible()

    const mounted = screen.getByRole('region', { name: '身体合成与回放' })
    fireEvent.click(screen.getByRole('button', { name: '从零件设计身体' }))
    expect(screen.getByRole('region', { name: '身体合成与回放' })).toBe(mounted)
    expect(io.runs()).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: '收起面板' }))
    await waitFor(() => expect(io.cancels()).toHaveLength(1))
    expect(io.cancels()[0]!.params).toEqual({ requestId: request.params.requestId })
    io.reply(io.cancels()[0]!.id, { cancelled: true })

    const reopened = await openChain()
    expect(reopened.getByText('尚未运行')).toBeVisible()
    expect(io.runs()).toHaveLength(1)
  })

  it('shows the recorded conversation card and recomputes only on request', async () => {
    const io = transport()
    const row = withBodyResults([conversation], <div>原始工具行</div>)
    render(<Shell {...identity}>{row}</Shell>)

    const card = screen.getByRole('region', { name: '身体合成结果' })
    expect(card).toHaveTextContent('通过 · 2 次尝试')
    expect(card).toHaveTextContent('选用 1 杆 70 mm · 伸缩 100 mm')
    expect(screen.getByText('原始工具行')).toBeVisible()
    expect(io.runs()).toHaveLength(0)

    await launch(within(card).getByRole('button', { name: '打开合成预览' }))
    const panel = await screen.findByRole('region', { name: '身体合成与回放' })
    expect(panel).toHaveAttribute('data-state', 'history')
    expect(within(panel).getByText('历史记录只有摘要')).toBeVisible()
    expect(io.runs()).toHaveLength(0)

    fireEvent.click(within(panel).getByRole('button', { name: '按历史输入重算' }))
    await waitFor(() => expect(io.runs()).toHaveLength(1))
    expect(io.runs()[0]!.params.experiment).toEqual(DEFAULT_CHAIN)
    complete(io, io.runs()[0]!, makeChainRun('pivot'), 2)
    await waitFor(() =>
      expect(within(panel).getByText(/本次重算 · 搬运通过/)).toBeVisible(),
    )
    expect(within(panel).getByText(/历史记录 · 搬运通过/)).toBeInTheDocument()
    expect(io.runs()).toHaveLength(1)
  })

  it('returns focus to the tool entry after closing the inspection rail', async () => {
    const io = transport()
    render(<Shell {...identity} />)
    showTools()

    const launcher = await screen.findByRole('button', { name: '从零件设计身体' })
    launcher.focus()
    await launch(launcher)
    await screen.findByRole('region', { name: '身体合成与回放' })

    const close = screen.getByRole('button', { name: '收起面板' })
    close.focus()
    fireEvent.click(close)
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: '身体合成与回放' })).toBeNull(),
    )

    expect(io.runs()).toHaveLength(0)
    expect(document.activeElement?.tagName).toBe('BUTTON')
    expect(document.activeElement?.textContent).toContain('从零件设计身体')
  })

  it('returns focus to the tool entry after an inspection covers an open file', async () => {
    const path = mode === 'code' ? 'D:/task/arm.ts' : 'D:/task/arm.md'
    const content = mode === 'code' ? 'export const lengthMm = 160' : '上臂长度 160 mm'
    render(<Shell {...identity} peekFile={{ path, content, requestId: 1 }} />)
    await screen.findByText(content)
    showTools()

    const launcher = await screen.findByRole('button', { name: '从零件设计身体' })
    launcher.focus()
    await launch(launcher)
    await screen.findByRole('region', { name: '身体合成与回放' })

    // Closing the covering inspection removes the rail instead of returning to
    // the file, so focus belongs to the tool entry that started this preview.
    const close = screen.getByRole('button', { name: '收起面板' })
    close.focus()
    fireEvent.click(close)
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: '身体合成与回放' })).toBeNull(),
    )

    expect(document.activeElement?.tagName).toBe('BUTTON')
    expect(document.activeElement?.textContent).toContain('从零件设计身体')
  })

  it('returns to the old file and manual slide before re-entering the chain', async () => {
    const path = mode === 'code' ? 'D:/task/arm.ts' : 'D:/task/arm.md'
    const content = mode === 'code' ? 'export const lengthMm = 160' : '上臂长度 160 mm'
    const io = transport()
    render(<Shell {...identity} peekFile={{ path, content, requestId: 1 }} />)

    const file = await screen.findByText(content)
    showTools()
    await openChain()
    expect(file).not.toBeVisible()

    // The file below the inspection is restored, not replaced, by returning.
    fireEvent.click(screen.getByRole('button', { name: '返回上个预览' }))
    expect(file).toBeVisible()
    expect(screen.queryByRole('region', { name: '身体合成与回放' })).toBeNull()

    // The manual slide remains its own preview and never starts the chain.
    const manual = await openOldSimulation()
    expect(manual.getByRole('button', { name: '参数' })).toBeVisible()
    expect(runSimulation).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '返回上个预览' }))
    expect(file).toBeVisible()

    const again = await openChain()
    expect(again.getByText('尚未运行')).toBeVisible()
    expect(io.runs()).toHaveLength(0)
  })
})
