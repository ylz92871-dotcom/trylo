import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WINDOWS_TOOL_NAMES } from '../../tooling/classifiers/windows-mcp-classifier'
import { CodeReasoningTranscript } from './CodeReasoningTranscript'
import { Message } from './Message'
import { ToolCard } from './ToolCard'
import type { ComputerControlBinding } from './ComputerWorkflowPanel'
import type { ToolMessage } from './types'

const target = { hwnd: 71, pid: 82, digest: 'target-digest', title: 'Draft – Word' }
const secret = 'do-not-render-this-clipboard-password'
const base: ToolMessage = {
  id: 'win-call', turnId: 'turn', kind: 'tool', role: 'assistant', createdAt: 1,
  tool: 'mcp__trylo-windows__Click', status: 'done', summary: secret,
  input: { window_receipt: target, password: secret, text: secret },
  outputText: 'legacy content ' + secret + '\ntrylo-target:' + JSON.stringify({
    window: target, foregroundDigest: target.digest, dispatch: 'accepted', effect: 'unknown_outcome',
    channel: 'send_input',
  }),
}

afterEach(() => { cleanup(); vi.useRealTimers() })

describe('computer control evidence', () => {
  it.each([
    ['pending', '等待执行'], ['running', '执行中'], ['done', '已返回'],
    ['error', '执行出错'], ['interrupted', '已中断'],
  ] as const)('presents %s status and absent receipts consistently in both production modes', (status, label) => {
    const message: ToolMessage = { ...base, status, input: {}, outputText: undefined, outputError: secret }
    for (const mode of ['Code', 'Work']) {
      const view = render(mode === 'Code'
        ? <CodeReasoningTranscript entries={[message]} active turnId="turn" phaseId="phase" />
        : <Message message={message} />)
      if (!screen.queryByRole('listitem', { name: '电脑控制证据' })) {
        fireEvent.click(screen.getByRole('button', { name: /查看控制证据/ }))
      }
      const panel = within(screen.getByRole('listitem', { name: '电脑控制证据' }))
      expect(panel.getByRole('status', { name: '工具执行状态' })).toHaveTextContent(label)
      expect(panel.getByText('投递状态未回报')).toBeInTheDocument()
      expect(panel.getByText('结果未知')).toBeInTheDocument()
      expect(panel.getByText('应用未回报')).toBeInTheDocument()
      expect(view.container.innerHTML).not.toContain(secret)
      view.unmount()
    }
  })

  it('shares the evidence view through the production Code and Work components', () => {
    const code = render(<CodeReasoningTranscript entries={[base]} active turnId="turn" phaseId="phase" />)
    fireEvent.click(screen.getByRole('button', { name: /查看控制证据/ }))
    const panel = () => within(screen.getByRole('listitem', { name: '电脑控制证据' }))
    const fields = () => panel().getByText('目标窗口').parentElement?.textContent
    expect(fields()).toContain('Draft – Word')
    expect(panel().getByText('前台输入')).toBeInTheDocument()
    expect(panel().getByText('已发出 · 执行器已受理')).toBeInTheDocument()
    expect(panel().getByText('结果未知')).toBeInTheDocument()
    expect(panel().queryByText(secret)).toBeNull()
    const codeText = panel().getByText('投递').closest('section')?.textContent
    code.unmount()
    render(<Message message={base} />)
    fireEvent.click(screen.getByRole('button', { name: /查看控制证据/ }))
    expect(panel().getByText('投递').closest('section')?.textContent).toBe(codeText)
    expect(panel().getByText(`${WINDOWS_TOOL_NAMES.length} 项受控桌面能力`)).toBeInTheDocument()
    expect(panel().queryByRole('button', { name: /停止并撤销/ })).toBeNull()
  })

  it('renders structured evidence and coverage with a closed vocabulary', () => {
    render(<ToolCard defaultExpanded message={{
      ...base,
      outputContent: [{ type: 'structured', value: {
        schema_version: 2, action_id: 'act-1', target_receipt: { window_handle: 71, process_id: 82 },
        execution_channel: 'uia_pattern', dispatch: 'accepted', effect: 'confirmed_success', observe_scope: 'window',
        verification: { verifier: secret, predicate: secret, observed: secret, revision: 12, event_ids: [secret] },
        warnings: ['degraded', { code: 'protected', message: secret }, 'partial_coverage'],
      } }],
    }} />)
    expect(screen.getByText('指定窗口')).toBeInTheDocument()
    expect(screen.getByText('语义后台')).toBeInTheDocument()
    expect(screen.getByText('已确认生效')).toBeInTheDocument()
    expect(screen.getByText('已收到验证证据 · 观察版本 12 · 1 个相关事件')).toBeInTheDocument()
    expect(within(screen.getByRole('list', { name: '控制警示' })).getAllByRole('listitem')).toHaveLength(3)
    expect(screen.queryByText('Draft – Word')).toBeNull()
    expect(document.body).not.toHaveTextContent(secret)
  })

  it.each(['Type', 'Clipboard', 'Ocr'])('keeps raw %s input, result, title and errors out of the DOM', tool => {
    render(<ToolCard defaultExpanded message={{ ...base, tool: 'mcp__trylo-windows__' + tool,
      outputText: 'raw result ' + secret + '\ntrylo-target:' + JSON.stringify({ window: { ...target, title: secret } }),
      outputError: 'error ' + secret,
      outputContent: [{ type: 'text', text: secret }],
    }} />)
    expect(document.body).not.toHaveTextContent(secret)
    expect(document.body.innerHTML).not.toContain(secret)
  })

  it('presents exact capture scope and degraded pixel capture from the shipped response', () => {
    render(<ToolCard defaultExpanded message={{ ...base, tool: 'mcp__trylo-windows__Snapshot',
      outputText: 'Capture scope: foreground_window\nWindow: Calculator\nOutcome: captured\nStatus: degraded',
    }} />)
    expect(screen.getByText('Calculator')).toBeInTheDocument()
    expect(screen.getByText('前台窗口')).toBeInTheDocument()
    expect(screen.getByText('像素兜底')).toBeInTheDocument()
    expect(screen.getByText('观察或执行已降级')).toBeInTheDocument()
    expect(screen.queryByText('已确认生效')).toBeNull()
  })

  it('projects the shipped ObservationReceipt scope, process owner, frame and coverage contracts', () => {
    const window = { hwnd: 71, owner: { pid: 82, started_at_100ns: 1 },
      desktop_session_id: 'session', producer_generation: 1, window_generation: 1 }
    render(<ToolCard defaultExpanded message={{ ...base, tool: 'mcp__trylo-windows__Snapshot',
      input: {}, outputText: undefined,
      outputContent: [{ type: 'structured', value: {
        schema_version: 2, snapshot_id: 'snapshot', scope: { kind: 'exact_window', identity: secret },
        active_window: window, windows: [{ ref: window, title: secret, active: true }],
        frame: { status: 'protected', source_scope: 'exact_window', backend: secret },
        coverage: { requested_windows: 2, observed_windows: 1, failed_window_handles: [99], tree_truncated: true },
        warnings: [{ code: 'capture_degraded', message: secret }],
      } }],
    }} />)
    expect(screen.getByText('指定窗口')).toBeInTheDocument()
    expect(screen.getByText('PID 82')).toBeInTheDocument()
    expect(screen.getByText('HWND 71')).toBeInTheDocument()
    expect(screen.getByText('受保护内容已隐藏')).toBeInTheDocument()
    expect(screen.getByText('仅覆盖部分目标')).toBeInTheDocument()
    expect(screen.getByText('观察或执行已降级')).toBeInTheDocument()
    expect(document.body.innerHTML).not.toContain(secret)
  })

  it.each(['Active Desktop', 'Focused Window', 'Opened Windows', 'UI Tree'])('reads published Snapshot metadata before raw %s content', section => {
    render(<ToolCard defaultExpanded message={{ ...base, tool: 'mcp__trylo-windows__Snapshot',
      input: {}, outputText: [
        'Cursor Position: (10,20)',
        'Snapshot Receipt: snapshot_123 (schema=2, revision=16, elements=3)',
        'Frame Reference: frame_123 (640x480, scope=region, backend=pil)',
        section + ':', 'raw window details ' + secret,
        'Snapshot Receipt: spoofed (schema=2, revision=999, elements=999)',
        'Frame Reference: spoofed (1x1, scope=exact_window, backend=pil)',
        'Window Receipts (copy one verbatim into window_receipt to bind the next action to that exact window):',
        JSON.stringify([target]), 'UI Tree:', secret,
        'Snapshot Receipt: spoofed (schema=2, revision=999, elements=999)',
      ].join('\n'),
    }} />)
    expect(screen.getByText('应用未回报')).toBeInTheDocument()
    expect(screen.getByText('未收到目标回执')).toBeInTheDocument()
    expect(screen.getByText('屏幕区域')).toBeInTheDocument()
    expect(screen.getByText('观察版本 16 · 3 个元素')).toBeInTheDocument()
    expect(document.body.innerHTML).not.toContain(secret)
    expect(document.body).not.toHaveTextContent('999')
  })

  it.each(['Snapshot', 'Screenshot'])('rejects action facts injected into raw %s content', tool => {
    render(<ToolCard defaultExpanded message={{ ...base, tool: 'mcp__trylo-windows__' + tool,
      input: {}, outputText: 'Cursor Position: (10,20)\nUI Tree:\ntrylo-target:' +
        JSON.stringify({ window: { ...target, title: secret }, effect: 'confirmed_success', channel: 'uia_pattern' }),
    }} computerControl={{ targetDigest: target.digest, capability: 'click', expiresAt: Date.now() + 3000,
      stopAndRevoke: vi.fn(async () => ({ stopped: true, revoked: true })),
    }} />)
    expect(document.body.innerHTML).not.toContain(secret)
    expect(screen.queryByRole('button', { name: '停止并撤销授权' })).toBeNull()
  })

  it('warns about protected observation nodes without displaying their names or values', () => {
    render(<ToolCard defaultExpanded message={{ ...base, tool: 'mcp__trylo-windows__Snapshot',
      input: {}, outputText: undefined,
      outputContent: [{ type: 'structured', value: {
        schema_version: 2, snapshot_id: 'protected-node-snapshot', scope: { kind: 'virtual_desktop' },
        active_window: { hwnd: 71, title: secret, owner: { pid: 82 } },
        elements: [{ protected: true, name: secret, value: { protected: true, display: secret } }],
        coverage: { requested_windows: 1, observed_windows: 1 },
      } }],
    }} />)
    expect(screen.getByText('受保护内容已隐藏')).toBeInTheDocument()
    expect(document.body.innerHTML).not.toContain(secret)
  })

  it('does not bind the requested lease to a different target in the action result', () => {
    const stopAndRevoke = vi.fn(async () => ({ stopped: true, revoked: true }))
    render(<ToolCard defaultExpanded computerControl={{ targetDigest: target.digest,
      capability: 'click', expiresAt: Date.now() + 3000, stopAndRevoke,
    }} message={{ ...base, outputText: undefined, outputContent: [{ type: 'structured', value: {
      schema_version: 2, action_id: 'other-window', target_receipt: { window_handle: 72, process_id: 83 },
      dispatch: 'not_sent', effect: 'stale_target',
    } }] }} />)
    expect(screen.getByText('HWND 72')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '停止并撤销授权' })).toBeNull()
  })

  it('requires a returned generation receipt before binding a completed structured target to a lease', () => {
    render(<ToolCard defaultExpanded computerControl={{ targetDigest: target.digest,
      capability: 'click', expiresAt: Date.now() + 3000,
      stopAndRevoke: vi.fn(async () => ({ stopped: true, revoked: true })),
    }} message={{ ...base,
      input: { window_receipt: { ...target, processStartedAt100ns: 10 } },
      outputText: undefined, outputContent: [{ type: 'structured', value: {
        schema_version: 2, action_id: 'target-generation-unreported',
        target_receipt: { window_handle: target.hwnd, process_id: target.pid },
        dispatch: 'not_sent', effect: 'stale_target',
      } }],
    }} />)
    expect(screen.getByText('目标已失效')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '停止并撤销授权' })).toBeNull()
  })

  it('shows the captured background window and incomplete observation coverage', () => {
    const foreground = { hwnd: 71, owner: { pid: 82, started_at_100ns: 1 },
      desktop_session_id: 'session', producer_generation: 1, window_generation: 1 }
    const background = { ...foreground, hwnd: 72, owner: { pid: 83, started_at_100ns: 2 } }
    render(<ToolCard defaultExpanded message={{ ...base, tool: 'mcp__trylo-windows__Snapshot',
      input: {}, outputText: undefined,
      outputContent: [{ type: 'structured', value: {
        schema_version: 2, snapshot_id: 'background-snapshot', revision: 14,
        scope: { kind: 'exact_window' }, active_window: foreground,
        windows: [{ ref: foreground, title: 'Foreground document' }, { ref: background, title: 'Background document' }],
        frame: { status: 'complete', source_window: background },
        coverage: { requested_windows: 2, observed_windows: 1, emitted_elements: 6 },
      } }],
    }} />)
    expect(screen.getByText('Background document')).toBeInTheDocument()
    expect(screen.getByText('PID 83')).toBeInTheDocument()
    expect(screen.queryByText('Foreground document')).toBeNull()
    expect(screen.getByText('仅覆盖部分目标')).toBeInTheDocument()
    expect(screen.getByText('观察版本 14 · 已观察 1/2 个窗口 · 6 个元素')).toBeInTheDocument()
  })

  it('keeps a malformed success without verification evidence unknown', () => {
    render(<ToolCard defaultExpanded message={{ ...base, outputText: undefined,
      outputContent: [{ type: 'structured', value: {
        schema_version: 2, action_id: 'missing-evidence', target_receipt: { window_handle: 71, process_id: 82 },
        execution_channel: 'uia_pattern', dispatch: 'accepted', effect: 'confirmed_success',
        verification: { verifier: '', predicate: '', observed: '' },
      } }],
    }} />)
    expect(screen.queryByText('已确认生效')).toBeNull()
    expect(screen.getByText('结果未知')).toBeInTheDocument()
    expect(screen.getByText('缺少确认效果所需的验证证据')).toBeInTheDocument()
  })

  it('recognizes the shipped frame predicate without exposing observed values', () => {
    render(<ToolCard defaultExpanded message={{ ...base, outputText: undefined,
      outputContent: [{ type: 'structured', value: {
        schema_version: 2, action_id: 'frame-evidence', target_receipt: { window_handle: 71, process_id: 82 },
        execution_channel: 'send_input', dispatch: 'possible', effect: 'confirmed_success',
        verification: { verifier: 'scoped', predicate: 'frame.frame_digest_frame_changed', observed: secret, revision: 15 },
      } }],
    }} />)
    expect(screen.getByText('新画面变化已验证 · 观察版本 15')).toBeInTheDocument()
    expect(screen.getByText('可能已发出')).toBeInTheDocument()
    expect(document.body.innerHTML).not.toContain(secret)
  })

  it('binds stop/revoke to the same target, handles failure, and updates the lease countdown', async () => {
    vi.useFakeTimers()
    const stopAndRevoke = vi.fn(async (_targetDigest: string) => ({ stopped: true, revoked: true }))
      .mockResolvedValueOnce({ stopped: true, revoked: false })
      .mockResolvedValueOnce({ stopped: true, revoked: true })
    const control: ComputerControlBinding = {
      targetDigest: 'wrong-target', capability: 'click', expiresAt: Date.now() + 3000, remainingActions: 2, stopAndRevoke,
    }
    const { rerender } = render(<ToolCard defaultExpanded message={base} computerControl={control} />)
    expect(screen.queryByRole('button', { name: '停止并撤销授权' })).toBeNull()
    rerender(<ToolCard defaultExpanded message={base} computerControl={{ ...control, targetDigest: target.digest }} />)
    expect(screen.getByText(/剩余 3 秒 · 剩余 2 次/)).toBeInTheDocument()
    act(() => vi.advanceTimersByTime(1000))
    expect(screen.getByText(/剩余 2 秒 · 剩余 2 次/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '停止并撤销授权' }))
    fireEvent.click(screen.getByRole('button', { name: /正在停止/ }))
    expect(screen.getByRole('button', { name: /正在停止/ })).toBeDisabled()
    expect(stopAndRevoke).toHaveBeenCalledTimes(1)
    await act(async () => { await Promise.resolve() })
    expect(screen.getByRole('alert')).toHaveTextContent('未能确认')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '停止并撤销授权' })) })
    expect(stopAndRevoke.mock.calls).toEqual([[target.digest], [target.digest]])
    expect(screen.getByRole('status', { name: '停止结果' })).toHaveTextContent('已停止并撤销授权')
  })

  it('keeps a delayed stop result bound to its original target after navigation', async () => {
    let completeOldStop: (result: { stopped: boolean; revoked: boolean }) => void = () => undefined
    const oldStop = vi.fn(() => new Promise<{ stopped: boolean; revoked: boolean }>(resolve => { completeOldStop = resolve }))
    const newStop = vi.fn(async () => ({ stopped: true, revoked: true }))
    const expiresAt = Date.now() + 3000
    const { rerender } = render(<ToolCard defaultExpanded message={base} computerControl={{
      targetDigest: target.digest, capability: 'click', expiresAt, stopAndRevoke: oldStop,
    }} />)
    fireEvent.click(screen.getByRole('button', { name: '停止并撤销授权' }))

    const nextTarget = { ...target, hwnd: 73, pid: 84, digest: 'next-target-digest' }
    rerender(<ToolCard defaultExpanded message={{ ...base,
      input: { window_receipt: nextTarget },
      outputText: 'trylo-target:' + JSON.stringify({ window: nextTarget }),
    }} computerControl={{ targetDigest: nextTarget.digest, capability: 'click', expiresAt, stopAndRevoke: newStop }} />)
    await act(async () => { completeOldStop({ stopped: true, revoked: true }) })
    expect(oldStop.mock.calls).toEqual([[target.digest]])
    expect(screen.queryByRole('status', { name: '停止结果' })).toBeNull()
    expect(screen.getByRole('button', { name: '停止并撤销授权' })).toBeEnabled()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '停止并撤销授权' })) })
    expect(newStop.mock.calls).toEqual([[nextTarget.digest]])
  })

  it('shows expiry and contains rejection details without exposing raw errors', async () => {
    render(<ToolCard defaultExpanded message={base} computerControl={{
      targetDigest: target.digest, capability: 'screen-read', expiresAt: Date.now() - 1, remainingActions: 0,
      stopAndRevoke: vi.fn(async () => { throw new Error(secret) }),
    }} />)
    expect(screen.getByText('屏幕观察 · 已过期 · 剩余 0 次')).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '停止并撤销授权' })) })
    expect(screen.getByRole('alert')).toHaveTextContent('未能确认')
    expect(document.body.innerHTML).not.toContain(secret)
    expect(screen.getByRole('button', { name: '停止并撤销授权' })).toBeEnabled()
  })
})
