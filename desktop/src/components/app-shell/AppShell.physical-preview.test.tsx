import { useState } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { loadSettings } from '../../settings/settings-store'
import type { ToolPlatformState } from '../../tooling/use-tool-platform-state'
import type { CliPolicyClient } from '../../user-learning/cli-policy'
import { runSimulation } from '../physical-design/simulation-client'
import { AppShell, type AppShellProps } from './AppShell'

// Keep both rails, the production launcher, the file's edit receipt and the
// simulation form mounted. Only isolate native I/O and Monaco's worker.
const openFile = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../../host-adapter/tauri-detect', () => ({ isTauri: () => true }))
vi.mock('../../host-adapter/computer-preview-window', () => ({
  onComputerPreviewClosed: async () => () => {},
  publishComputerPreview: async () => {},
}))
vi.mock('../work/tryloHostAdapter', () => ({ createTryloHostAdapter: () => ({ openFile }) }))
vi.mock('../physical-design/simulation-client', () => ({ runSimulation: vi.fn() }))
vi.mock('../../monaco-init', () => ({}))
vi.mock('../preview/CodePreview', () => ({
  CodePreview: ({ content }: { content: string }) => <pre>{content}</pre>,
}))

class ResizeFixture {
  observe(): void {}
  disconnect(): void {}
}

beforeAll(async () => { await import('../physical-design/SimulationDialog') })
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
  expectedTools: ['simulate_body', 'study_bodies'], checkedAt: 0, autoUpdate: false,
  protocol: 'not-checked', detail: '', reportedVersion: null, versionMatches: null,
} as const
const platform: ToolPlatformState = {
  serviceHealth: 'ready', packages: [pkg], byId: { [pkg.id]: pkg }, loading: false,
  actions: {}, transportError: null, refresh: vi.fn(), install: vi.fn(), installBrowser: vi.fn(), uninstall: vi.fn(),
}

type ShellProps = Pick<AppShellProps, 'topMode' | 'activeSessionId' | 'peekFile' | 'learningEdit'>

function Shell(props: ShellProps) {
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
      <div>Conversation</div>
    </AppShell>
  )
}

function openDirectory() {
  fireEvent.click(screen.getByRole('button', { name: '工具与技能' }))
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索工具' }), {
    target: { value: 'simulate_body' },
  })
}

async function launchSimulation(button: HTMLElement) {
  // A warmed module still suspends on the first React.lazy mount. Let React
  // commit that transition before checking the rail or settings dialog.
  await act(async () => {
    fireEvent.click(button)
    await vi.dynamicImportSettled()
  })
}

async function openSimulation() {
  await launchSimulation(screen.getByRole('button', { name: '打开搬运仿真' }))
  const panel = await screen.findByRole('region', { name: '搬运仿真' })
  expect(screen.getByRole('tabpanel', { name: '预览' })).toContainElement(panel)
  expect(screen.queryByRole('dialog')).toBeNull()
  return within(panel)
}

describe.each(['code', 'work'] as const)('%s physical preview in AppShell', mode => {
  const identity = { topMode: mode, activeSessionId: mode + '-one' }

  it('returns to the same file and edit receipt with focus on the preview tab', async () => {
    const path = mode === 'code' ? 'arm.ts' : 'arm.md'
    const content = mode === 'code' ? 'export const lengthMm = 160' : '上臂长度 160 mm'
    const baseline = { originId: 'original', generation: 'first', before: 'before' }
    const client = vi.fn<Parameters<CliPolicyClient>, ReturnType<CliPolicyClient>>(async action =>
      action.action === 'begin' ? { status: 'ready', ...baseline } : { status: 'recorded' })
    render(<Shell {...identity} peekFile={{ path: 'D:/task/' + path, content, requestId: 1 }}
      learningEdit={{ path, client }} />)
    const file = await screen.findByText(content)
    fireEvent.click(screen.getByRole('button', { name: '编辑产物并记录修改' }))
    const record = await screen.findByRole('button', { name: '记录我的修改' })
    expect(openFile).toHaveBeenCalledWith('D:/task/' + path)

    openDirectory()
    await openSimulation()
    expect(file).toBeInTheDocument()
    expect(file).not.toBeVisible()
    expect(record).not.toBeVisible()
    expect(runSimulation).not.toHaveBeenCalled()

    const back = screen.getByRole('button', { name: '返回上个预览' })
    back.focus()
    fireEvent.click(back)
    expect(screen.getByRole('tab', { name: '预览' })).toHaveFocus()
    expect(file).toBeVisible()
    expect(record).toBeVisible()
    expect(screen.queryByRole('region', { name: '搬运仿真' })).toBeNull()
    fireEvent.click(record)
    expect(await screen.findByText('已记录这次结构调整，相关任务可试用。')).toBeVisible()
    expect(client.mock.calls.map(([action]) => action)).toEqual([
      { action: 'begin', path }, { action: 'commit', path, ...baseline },
    ])
  })

  it('opens the closed rail and cancels only the current simulation on close or navigation', async () => {
    const app = render(<Shell {...identity} />)
    openDirectory()
    async function start() {
      const panel = await openSimulation()
      vi.mocked(runSimulation).mockReturnValueOnce(new Promise(() => {}))
      fireEvent.click(panel.getByRole('button', { name: '运行仿真' }))
      const signal = vi.mocked(runSimulation).mock.calls.at(-1)![1]
      expect(signal.aborted).toBe(false)
      return signal
    }
    const first = await start()
    fireEvent.click(screen.getByRole('tab', { name: '文件' }))
    expect(screen.queryByRole('region', { name: '搬运仿真' })).toBeNull()
    const resumed = await openSimulation()
    expect(first.aborted).toBe(false)
    expect(resumed.getByRole('button', { name: '停止仿真' })).toBeVisible()
    expect(runSimulation).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '收起面板' }))
    expect(first.aborted).toBe(true)
    const second = await start()
    app.rerender(<Shell {...identity} activeSessionId={mode + '-two'} />)
    expect(second.aborted).toBe(true)
    expect(screen.queryByRole('region', { name: '搬运仿真' })).toBeNull()
    expect(runSimulation).toHaveBeenCalledTimes(2)
  })

  it('keeps the unsaved browser selection when the settings simulation closes', async () => {
    render(<Shell {...identity} />)
    openDirectory()
    fireEvent.click(screen.getByRole('button', { name: '打开完整工具设置' }))
    const settings = within(await screen.findByRole('dialog', { name: '设置' }))
    const choice = settings.getByRole('radio', { name: /Chrome DevTools/ })
    expect(choice).not.toBeChecked()
    fireEvent.click(choice)
    const launcher = settings.getByRole('button', { name: '打开搬运仿真' })
    launcher.focus()
    await launchSimulation(launcher)
    const modal = within(await screen.findByRole('dialog', { name: '搬运仿真' }))
    fireEvent.click(modal.getByRole('button', { name: '关闭搬运仿真' }))
    expect(choice).toBeVisible()
    expect(choice).toBeChecked()
    expect(launcher).toHaveFocus()
    expect(runSimulation).not.toHaveBeenCalled()
  })
})
