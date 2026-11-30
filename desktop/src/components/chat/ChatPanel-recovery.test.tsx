// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { forwardRef, type ComponentType, type ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { ChatPanel, type ChatPanelProps } from './ChatPanel'
import type { FooterContext, ListItem } from './MessageList'
import { recordSendFailure } from './send-failure-notice'
import { TurnNotStartedError } from '../../runtime/turn-not-started-error'

vi.mock('react-virtuoso', () => ({
  Virtuoso: forwardRef(function FixtureList(props: {
    data: readonly ListItem[]
    itemContent: (index: number, item: ListItem) => ReactNode
    context: FooterContext
    components: { Footer: ComponentType<{ context: FooterContext }> }
  }, _ref) {
    const Footer = props.components.Footer
    return <div>{props.data.map((item, index) => props.itemContent(index, item))}<Footer context={props.context} /></div>
  }),
}))
afterEach(cleanup)
const noop = () => undefined
function props(mode: 'code' | 'work'): ChatPanelProps {
  const messages: ChatPanelProps['messages'] = [
    {
      id: 'first',
      kind: 'text',
      role: 'user',
      text: 'original task',
      turnId: 'first',
      createdAt: 1,
    },
    {
      id: 'later',
      kind: 'text',
      role: 'user',
      text: 'why did it stop?',
      turnId: 'later',
      createdAt: 2,
    },
    {
      id: 'error',
      kind: 'error',
      role: 'system',
      userMessage: 'previous execution detached',
      diagnosticId: 'fixture-detached',
      createdAt: 3,
    },
  ]
  return {
    context: {} as ChatPanelProps['context'],
    artifactHost: {} as ChatPanelProps['artifactHost'],
    workspaceRoot: 'D:/recovery',
    activeSession: null,
    topMode: mode,
    codeMode: 'agent',
    hasApiKey: true,
    onCodeModeChange: noop,
    onApplyPlan: noop,
    messages,
    text: '',
    onTextChange: noop,
    onSend: noop,
    workMessages: messages,
    workInput: '',
    onWorkInputChange: noop,
    onWorkSend: noop,
    workRunning: true,
    running: true,
    workCanSend: false,
    sendingDisabled: true,
    recoveryState: { kind: 'reconnecting' },
    workRecoveryState: { kind: 'reconnecting' },
    permissionLevel: 'ask',
    permissionSource: 'conversation',
    onPermissionLevelChange: noop,
    contextUsed: 0,
    contextWindow: 128000,
    model: 'fixture',
    onCompact: noop,
    activeProcessId: null,
    attachments: [],
    onAddAttachment: noop,
    onRemoveAttachment: noop,
    attachmentLoading: 0,
    failed: [],
    onDismissFailed: noop,
    workAttachments: [],
    onAddWorkAttachment: noop,
    onRemoveWorkAttachment: noop,
    workAttachmentLoading: 0,
    workFailed: [],
    onDismissWorkFailed: noop,
    isDragging: false,
    editingMessageId: null,
    onEditMessage: noop,
    onSaveEdit: noop,
    onCancelEdit: noop,
  }
}
it.each(['code', 'work'] as const)(
  '%s displays native output reconnection instead of new-turn preparation after a failed send',
  (mode) => {
    render(<ChatPanel {...props(mode)} />)
    expect(screen.queryByText('正在准备…')).toBeNull()
    expect(screen.getAllByText('正在重新连接…').length).toBeGreaterThan(0)
  },
)

it.each(['code', 'work'] as const)('%s shows a saved startup refusal as a send notice', (mode) => {
  const panel = props(mode)
  const messages: ChatPanelProps['messages'] = [
    { id: 'user-failed', kind: 'text', role: 'user', text: 'keep my message', turnId: 'user-failed',
      createdAt: 1, turnStartedAt: 1, turnTiming: { outcome: 'failed', elapsedMs: 5000 } },
    { id: 'error', kind: 'error', role: 'system', createdAt: 5001, diagnosticId: 'work-send-failed:user-failed',
      userMessage: '发送失败：会话恢复检查未完成，历史记录已保留，请重试。（nonzero_exit: exit=1）' },
  ]
  render(
    <ChatPanel {...panel} messages={messages} workMessages={messages} running={false} workRunning={false}
      recoveryState={undefined} workRecoveryState={undefined} />,
  )
  expect(screen.getByText('消息未发送')).toBeTruthy()
  expect(screen.getByText('keep my message')).toBeTruthy()
  expect(screen.queryByText('Task failed')).toBeNull()
  expect(screen.queryByText(/执行失败.*用时/)).toBeNull()
  expect(screen.getByText('诊断信息').closest('details')?.open).toBe(false)
})

it.each(['code', 'work'] as const)('%s preserves distinct startup, uncertain delivery and execution outcomes', (mode) => {
  const panel = props(mode)
  const unsent = recordSendFailure([
    { id: 'unsent', kind: 'text', role: 'user', text: 'first request', createdAt: 1, turnStartedAt: 1 },
  ], 'unsent', 1001, new TurnNotStartedError(new Error('CLI unavailable')))
  const uncertain = recordSendFailure([...unsent,
    { id: 'uncertain', kind: 'text', role: 'user', text: 'second request', createdAt: 1002, turnStartedAt: 1002 },
  ], 'uncertain', 2002, new Error('IPC reply missing'))
  const messages: ChatPanelProps['messages'] = [...uncertain,
    { id: 'executed', kind: 'text', role: 'user', text: 'third request', createdAt: 2003,
      turnTiming: { outcome: 'failed', elapsedMs: 3000 } },
    { id: 'terminal-error', kind: 'error', role: 'system', createdAt: 5003,
      diagnosticId: 'terminal:executed', userMessage: 'real execution failure' },
  ]

  render(<ChatPanel {...panel} messages={messages} workMessages={messages} running={false} workRunning={false}
    recoveryState={undefined} workRecoveryState={undefined} />)
  expect(screen.getByText('消息未发送')).toBeTruthy()
  expect(screen.getByText('发送未确认')).toBeTruthy()
  expect(screen.getByText('first request')).toBeTruthy()
  expect(screen.getByText('second request')).toBeTruthy()
  expect(screen.getByText('Task failed')).toBeTruthy()
  expect(screen.getByText('real execution failure')).toBeTruthy()
  expect(screen.getAllByText(/执行失败.*用时/).map(label => label.textContent)).toEqual(['执行失败 · 用时 0:03'])
})


it.each(['code', 'work'] as const)('%s hides obsolete progress cards from restored conversation history', mode => {
  const panel = props(mode)
  const messages: ChatPanelProps['messages'] = [
    { id: 'user', kind: 'text', role: 'user', createdAt: 1, text: 'deliver the report' },
    { id: 'pending', kind: 'notice', role: 'system', createdAt: 2, turnId: 'user', text: 'Compacting context (60k → —)…' },
    { id: 'result', kind: 'text', role: 'assistant', createdAt: 3, turnId: 'user', text: 'report delivered' },
  ]
  render(<ChatPanel {...panel} messages={messages} workMessages={messages} running={false} workRunning={false}
    recoveryState={undefined} workRecoveryState={undefined} />)
  expect(screen.queryByText('正在压缩上下文')).toBeNull()
  expect(screen.getByText('report delivered')).toBeTruthy()
})
