import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { toolPreviewState, type ToolPreviewState } from '../../tooling/tool-preview-state'
import type { SoftwareWorkspaceController } from '../../tooling/use-software-workspace'
import type { SoftwareFrame, SoftwareState } from '../../tooling/software-workspace-types'
import { SoftwareWorkspacePanel } from './SoftwareWorkspacePanel'

function createController(
  overrides: Partial<SoftwareWorkspaceController> = {},
): SoftwareWorkspaceController {
  return {
    state: undefined,
    frame: undefined,
    error: '',
    busy: false,
    open: true,
    mode: 'window',
    selectedWindow: undefined,
    available: true,
    setOpen: vi.fn(),
    setMode: vi.fn(),
    selectWindow: vi.fn(),
    refresh: vi.fn(async () => {}),
    command: vi.fn(async () => {}),
    ...overrides,
  }
}

const runningState: SoftwareState = {
  scope: '["d:/project","chat-1"]',
  sessionId: 'session-1',
  revision: 1,
  state: 'running',
  detail: '',
  control: 'user',
  inFlight: 0,
  applications: [
    {
      id: 'app-1',
      name: 'SolidWorks',
      path: 'C:\\Program Files\\SOLIDWORKS\\SLDWORKS.exe',
      kind: 'solidworks',
      running: true,
    },
  ],
  windows: [{ id: 'win-1', title: 'Part1.SLDPRT', dialog: false, rect: [0, 0, 1280, 800] }],
  installed: [
    {
      name: 'SolidWorks',
      path: 'C:\\Program Files\\SOLIDWORKS\\SLDWORKS.exe',
      kind: 'solidworks',
    },
  ],
}

const sampleFrame: SoftwareFrame = {
  sessionId: 'session-1',
  seq: 1,
  windowId: 'win-1',
  mode: 'window',
  title: 'Part1.SLDPRT',
  dialog: false,
  data: 'iVBORw0KGgo=',
  mimeType: 'image/png',
  width: 1280,
  height: 800,
  timestamp: Date.now(),
}

describe('SoftwareWorkspacePanel', () => {
  it('renders empty state with launch CTA and opens launcher popover', async () => {
    const controller = createController({
      state: {
        ...runningState,
        state: 'idle',
        applications: [],
        windows: [],
      },
    })

    render(<SoftwareWorkspacePanel controller={controller} width={420} onClose={vi.fn()} />)

    expect(screen.getByText('独立的后台软件视口')).toBeTruthy()

    const launchButtons = screen.getAllByRole('button', { name: /启动软件/ })
    fireEvent.click(launchButtons[0]!)

    expect(screen.getByRole('region', { name: '选择软件' })).toBeTruthy()
    expect(screen.getByLabelText('搜索已安装软件')).toBeTruthy()
    expect(screen.getByText('SolidWorks')).toBeTruthy()
  })

  it('filters untitled Win32 helper windows and avoids double-highlighting tabs', () => {
    const multiWindowState: SoftwareState = {
      ...runningState,
      windows: [
        { id: 'helper-1', title: '', dialog: false, rect: [0, 0, 100, 100] },
        { id: 'helper-2', title: '   ', dialog: false, rect: [0, 0, 100, 100] },
        { id: 'win-1', title: '豆包', dialog: false, rect: [0, 0, 1920, 1080] },
        { id: 'win-2', title: '设置', dialog: true, rect: [0, 0, 640, 480] },
      ],
    }
    const controller = createController({
      state: multiWindowState,
      frame: { ...sampleFrame, title: '豆包', width: 1920, height: 1080 },
      selectedWindow: undefined,
    })

    render(<SoftwareWorkspacePanel controller={controller} width={480} onClose={vi.fn()} />)

    const tabs = screen.getAllByRole('tab')
    expect(tabs.map((tab) => tab.textContent)).toEqual(['自动', '豆包', '设置'])
    expect(tabs.filter((tab) => tab.getAttribute('aria-selected') === 'true')).toHaveLength(1)
    expect(screen.getByRole('tab', { name: '自动' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('tab', { name: '豆包' }).getAttribute('data-current')).toBe('true')
  })

  it('uses compact monitor + workbench console in narrow dock for 16:9 frames and supports wide & fit transitions', () => {
    const onToggleWide = vi.fn()
    const controller = createController({
      state: {
        ...runningState,
        control: 'agent',
        windows: [{ id: 'win-1', title: '豆包', dialog: false, rect: [0, 0, 1920, 1080] }],
      },
      frame: { ...sampleFrame, title: '豆包', width: 1920, height: 1080 },
    })

    render(
      <SoftwareWorkspacePanel
        controller={controller}
        width={440}
        wide={false}
        canWide={true}
        onToggleWide={onToggleWide}
        onClose={vi.fn()}
      />,
    )

    const panel = screen.getByRole('complementary', { name: '软件工作区' })
    expect(panel.getAttribute('data-layout')).toBe('monitor')
    expect(screen.getByRole('region', { name: '工作台控制' })).toBeTruthy()
    expect(screen.queryByRole('toolbar', { name: '画布视图控制' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /^宽屏工作台/ }))
    expect(onToggleWide).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '展开宽屏工作台' }))
    expect(onToggleWide).toHaveBeenCalledTimes(2)

    fireEvent.click(screen.getByRole('button', { name: /铺满侧栏/ }))
    expect(panel.getAttribute('data-layout')).toBe('stage')
    expect(controller.command).toHaveBeenCalledWith({
      operation: 'control',
      input: { heldByUser: true },
    })
  })

  it('renders stage HUD, view switcher, input bar, and stop confirmation when wide', () => {
    const controller = createController({
      state: runningState,
      frame: sampleFrame,
    })

    render(
      <SoftwareWorkspacePanel
        controller={controller}
        width={860}
        wide={true}
        canWide={true}
        onToggleWide={vi.fn()}
        onClose={vi.fn()}
      />,
    )

    const panel = screen.getByRole('complementary', { name: '软件工作区' })
    expect(panel.getAttribute('data-layout')).toBe('stage')
    expect(screen.getByRole('tab', { name: 'Part1.SLDPRT' })).toBeTruthy()
    expect(screen.getByRole('toolbar', { name: '画布视图控制' })).toBeTruthy()
    expect(screen.getByRole('status').textContent).toContain('由你操作')
    expect(screen.getByRole('status').textContent).toContain('1280×800')
    expect(screen.getByLabelText('画面缩放')).toBeTruthy()
    expect(screen.getByRole('button', { name: '贴合' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '模型视图' })).toBeTruthy()
    expect(screen.getByLabelText('输入到软件')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Esc' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '交还模型' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '结束软件工作区' }))
    expect(screen.getByRole('dialog').textContent).toContain('结束这个软件工作区？')
    fireEvent.click(screen.getByRole('button', { name: '继续工作' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('renders error banner and allows refreshing state', () => {
    const controller = createController({
      state: {
        ...runningState,
        state: 'error',
        applications: [],
        windows: [],
        detail: '连接已断开',
      },
    })

    render(<SoftwareWorkspacePanel controller={controller} width={420} onClose={vi.fn()} />)

    expect(screen.getByRole('alert').textContent).toContain('连接已断开')
    fireEvent.click(screen.getByRole('button', { name: '刷新状态' }))
    expect(controller.refresh).toHaveBeenCalledTimes(1)
  })

  it('offers grouped high-resolution presets and dispatches resize commands', () => {
    const controller = createController({
      state: runningState,
      frame: sampleFrame,
    })

    render(<SoftwareWorkspacePanel controller={controller} width={860} onClose={vi.fn()} />)

    const sizeSelect = screen.getByLabelText('调整软件窗口尺寸') as HTMLSelectElement
    expect(sizeSelect.querySelector('option[value="2560x1440"]')).toBeTruthy()
    expect(sizeSelect.querySelector('option[value="3840x2160"]')).toBeTruthy()

    fireEvent.change(sizeSelect, { target: { value: '2560x1440' } })
    expect(controller.command).toHaveBeenCalledWith({
      operation: 'resize',
      input: { windowId: 'win-1', width: 2560, height: 1440 },
    })
  })

  it('supports Chinese IME composition and control keys via canvas proxy', () => {
    const controller = createController({
      state: runningState,
      frame: sampleFrame,
    })

    render(<SoftwareWorkspacePanel controller={controller} width={860} onClose={vi.fn()} />)

    const imeProxy = screen.getByLabelText('软件键盘输入') as HTMLTextAreaElement

    fireEvent.compositionStart(imeProxy)
    fireEvent.keyDown(imeProxy, { key: 'Enter' })
    fireEvent.change(imeProxy, { target: { value: '你好世界' } })
    expect(controller.command).not.toHaveBeenCalled()

    fireEvent.compositionEnd(imeProxy, { data: '你好世界' })
    expect(controller.command).toHaveBeenCalledWith(
      {
        operation: 'input',
        input: { kind: 'text', windowId: 'win-1', text: '你好世界' },
      },
      'session-1',
    )
    expect(imeProxy.value).toBe('')

    fireEvent.change(imeProxy, { target: { value: 'abc' } })
    expect(controller.command).toHaveBeenCalledWith(
      {
        operation: 'input',
        input: { kind: 'text', windowId: 'win-1', text: 'abc' },
      },
      'session-1',
    )

    fireEvent.keyDown(imeProxy, { key: 'Enter' })
    expect(controller.command).toHaveBeenCalledWith(
      {
        operation: 'input',
        input: { kind: 'key', windowId: 'win-1', key: 'Enter' },
      },
      'session-1',
    )

    fireEvent.paste(imeProxy, {
      clipboardData: {
        getData: () => '粘贴中文内容',
      },
    })
    expect(controller.command).toHaveBeenCalledWith(
      {
        operation: 'input',
        input: { kind: 'text', windowId: 'win-1', text: '粘贴中文内容' },
      },
      'session-1',
    )
  })

  it('renders software activity timeline and transient AI click ripple overlay', () => {
    const controller = createController({
      state: { ...runningState, control: 'agent' },
      frame: sampleFrame,
    })
    const activity: ToolPreviewState = {
      title: '点击',
      status: '执行中',
      detail: '点击 发送',
      hasTools: true,
      hasStarted: true,
      active: true,
      stepCount: 2,
      action: {
        id: 'act-2',
        title: '点击',
        target: '发送',
        status: '执行中',
        point: { x: 640, y: 400, space: 'viewport' },
      },
      actions: [
        { id: 'act-1', title: '启动软件', target: 'SLDWORKS.exe', status: '已完成', durationMs: 1200 },
        {
          id: 'act-2',
          title: '点击',
          target: '发送',
          status: '执行中',
          point: { x: 640, y: 400, space: 'viewport' },
        },
      ],
    }

    const { container } = render(
      <SoftwareWorkspacePanel
        controller={controller}
        width={860}
        activity={activity}
        onClose={vi.fn()}
      />,
    )

    const ripple = container.querySelector('.software-workspace__action-ripple')
    expect(ripple).toBeTruthy()
    expect(ripple?.textContent).toContain('点击')

    const activityRegion = screen.getByRole('region', { name: '软件操作记录' })
    expect(activityRegion.textContent).toContain('正在执行 · 点击')

    fireEvent.click(screen.getByRole('button', { name: /操作记录/ }))
    const list = screen.getByRole('list', { name: '最近软件操作' })
    expect(list.textContent).toContain('启动软件 · SLDWORKS.exe')
    expect(list.textContent).toContain('1.2s')
  })

  it('projects software tool messages via toolPreviewState', () => {
    const projected = toolPreviewState(
      [
        { id: 'u1', kind: 'text', role: 'user', createdAt: 1000, text: '打开豆包并发送消息' },
        {
          id: 't1',
          kind: 'tool',
          role: 'assistant',
          createdAt: 1100,
          turnId: 'u1',
          tool: 'mcp__trylo-software__software_input',
          input: { kind: 'click', x: 320, y: 240, target: '发送' },
          summary: '点击发送',
          status: 'running',
        },
      ],
      'software',
      { running: true },
    )

    expect(projected.hasTools).toBe(true)
    expect(projected.active).toBe(true)
    expect(projected.action?.title).toBe('点击')
    expect(projected.action?.point).toEqual({ x: 320, y: 240, space: 'viewport' })
  })
})
