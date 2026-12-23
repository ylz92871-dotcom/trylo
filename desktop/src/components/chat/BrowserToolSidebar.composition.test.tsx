import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AppShell, type AppShellProps } from '../app-shell/AppShell'
import { loadSettings } from '../../settings/settings-store'
import type { BrowserPreviewController } from '../../tooling/use-browser-preview'

// Native browser composition does not start the independent Monaco workers.
vi.mock('../../monaco-init', () => ({}))

class ResizeFixture { observe(): void {} disconnect(): void {} }
beforeEach(() => { vi.stubGlobal('ResizeObserver', ResizeFixture) })
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it.each(['code', 'work'] as const)('routes shared profile and recovery controls through the real %s shell', async mode => {
  const scope = JSON.stringify(['d:/task', `${mode}-session`])
  const setProfileMode = vi.fn(async () => {})
  const clearProfile = vi.fn(async () => {})
  const recoverPage = vi.fn(async () => {})
  const noop = (): void => {}
  const preview: BrowserPreviewController = {
    scope, status: 'running', detail: '', url: 'https://page.test', frameSeq: 0, latestFrame: null, zoom: 1,
    nativeState: {
      ok: true, scope, state: 'running', detail: '', control: 'agent', inFlight: 0,
      activeLabel: 'page', tabs: [{ id: 'target', label: 'page', title: 'Page', url: 'https://page.test' }],
    },
    profileMode: 'conversation', setProfileMode, clearProfile, recoverPage,
    processFailures: [{ scope, label: 'page', kind: 'renderer', recovery: 'rebuild' }],
    latestDownload: { scope, label: 'page', kind: 'completed', id: 'download', path: 'D:/downloads/报告.xlsx' },
    browserNotice: '网页权限请求已拒绝（麦克风）',
    start: async () => {}, stop: async () => {}, navigate: async () => {}, input: async () => {},
    setVisible: vi.fn(), setViewportSize: noop, setBounds: async () => {}, setZoom: async () => {},
    takeControl: async () => {}, releaseControl: async () => {}, selectTab: async () => {}, createTab: async () => {},
  }
  const props: AppShellProps = {
    topMode: mode, workspaces: [{ id: 'project', name: 'Project', root: 'D:/task' }], currentWorkspaceId: 'project',
    sessions: [], activeSessionId: `${mode}-session`, runningSessionIds: new Set(),
    leftRailCollapsed: true, onToggleLeftRail: noop, onSwitchWorkspace: noop, onOpenFolder: noop,
    onCloseWorkspace: noop, onSelectSession: noop, onNewSession: noop, onDeleteSession: noop,
    onRenameSession: noop, onArchiveSession: noop, onUnarchiveSession: noop,
    children: <div>Conversation</div>, settings: loadSettings(), fileTreeRoot: null,
    rightRailOpen: false, onToggleRightRail: noop, leftWidth: 304, onLeftWidthChange: noop,
    rightWidth: 320, onRightWidthChange: noop, settingsOpen: false, onSettingsOpenChange: noop,
    onSettingsSave: noop, remotePairingOpen: false, onRemotePairingOpenChange: noop,
    browserPreview: preview,
  }
  const view = render(<AppShell {...props} />)
  expect(view.container.querySelector('.app-shell')?.getAttribute('data-mode')).toBe(mode)
  fireEvent.click(screen.getByRole('button', { name: '浏览器侧栏' }))
  await waitFor(() => expect(preview.setVisible).toHaveBeenLastCalledWith(true))
  expect(screen.getByText('网页权限请求已拒绝（麦克风）')).toBeTruthy()
  expect(screen.getByText('下载完成 · D:/downloads/报告.xlsx')).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: '恢复页面' }))
  await waitFor(() => expect(recoverPage).toHaveBeenCalledWith('page'))
  fireEvent.click(screen.getByRole('button', { name: '页面显示设置' }))
  fireEvent.change(screen.getByLabelText('浏览器登录配置'), { target: { value: 'project' } })
  await waitFor(() => expect(setProfileMode).toHaveBeenCalledWith('project'))
  await waitFor(() => expect((screen.getByLabelText('浏览器登录配置') as HTMLSelectElement).disabled).toBe(false))

  fireEvent.click(screen.getByRole('button', { name: '清除站点数据' }))
  fireEvent.click(screen.getByRole('button', { name: '取消' }))
  expect(clearProfile).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '清除站点数据' }))
  fireEvent.click(screen.getByRole('button', { name: '确认清除站点数据' }))
  await waitFor(() => expect(clearProfile).toHaveBeenCalledTimes(1))
  fireEvent.click(screen.getByRole('button', { name: '收起浏览器侧栏' }))
  await waitFor(() => expect(preview.setVisible).toHaveBeenLastCalledWith(false))
})
