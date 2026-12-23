import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SentPolicyReceipt } from '../user-learning/SentPolicyReceipt'
import type { CliPolicyClient } from '../../user-learning/cli-policy'
import { usePolicyReceipt } from '../../user-learning/use-policy-receipt'
import { ChatPanel, type ChatPanelProps } from './ChatPanel'
import { applyEvents } from './events'
import type { ChatMessage } from './types'

afterEach(cleanup)
const noop = () => undefined
function props(mode: 'code' | 'work'): ChatPanelProps {
  return {
    context: {} as ChatPanelProps['context'], artifactHost: {} as ChatPanelProps['artifactHost'],
    workspaceRoot: 'D:/parity', activeSession: null, topMode: mode, codeMode: 'agent',
    onCodeModeChange: noop, onApplyPlan: noop, messages: [], text: '', onTextChange: noop, onSend: noop,
    workMessages: [], workInput: '', onWorkInputChange: noop, onWorkSend: noop, workRunning: false, workCanSend: true,
    permissionLevel: 'ask', permissionSource: 'conversation', onPermissionLevelChange: noop,
    contextUsed: 0, contextWindow: 128000, model: 'test', onCompact: noop, activeProcessId: null,
    attachments: [], onAddAttachment: noop, onRemoveAttachment: noop, attachmentLoading: 0, failed: [], onDismissFailed: noop,
    workAttachments: [], onAddWorkAttachment: noop, onRemoveWorkAttachment: noop, workAttachmentLoading: 0, workFailed: [], onDismissWorkFailed: noop,
    isDragging: false, editingMessageId: null, onEditMessage: noop, onSaveEdit: noop, onCancelEdit: noop,
  }
}

it.each(['code', 'work'] as const)('%s gives the same actionable model-setup notice once', mode => {
  const openSettings = vi.fn()
  render(<ChatPanel {...props(mode)} hasApiKey={false} onOpenSettings={openSettings} />)
  expect(screen.getAllByText('尚未配置模型服务')).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: '打开设置' }))
  expect(openSettings).toHaveBeenCalledOnce()
  expect(screen.getAllByRole('textbox')).toHaveLength(1)
})

it.each(['code', 'work'] as const)('%s omits setup when a personal or account model is available', mode => {
  const view = render(<ChatPanel {...props(mode)} hasApiKey />)
  expect(screen.queryByText('尚未配置模型服务')).toBeNull()
  view.rerender(<ChatPanel {...props(mode)} hasApiKey={false} poolModel="account-model" />)
  expect(screen.queryByText('尚未配置模型服务')).toBeNull()
})

it.each(['code', 'work'] as const)('%s discusses tool creation in the current conversation', mode => {
  const openTools = vi.fn()
  const send = vi.fn()
  const draft = '想做个合并 CSV 的工具'
  const panel = { ...props(mode), hasApiKey: true, onOpenTools: openTools,
    text: draft, workInput: draft, onSend: send, onWorkSend: send }
  const view = render(<ChatPanel {...panel} />)
  const plus = screen.getByRole('button', { name: '添加和设置' })
  const input = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement

  fireEvent.click(plus)
  fireEvent.click(screen.getByRole('menuitem', { name: '创建工具' }))
  expect(openTools).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
  expect(document.activeElement).toBe(input)
  expect(input.value).toBe(draft)
  expect(screen.getAllByRole('textbox')).toHaveLength(1)

  fireEvent.keyDown(input, { key: 'Enter' })
  expect(send).toHaveBeenLastCalledWith(draft, 'tool-creation')
  const firstTurn: ChatMessage = { id: 'turn-1', kind: 'text', role: 'user', text: draft, createdAt: 1 }
  view.rerender(<ChatPanel {...panel} messages={[firstTurn]} workMessages={[firstTurn]} />)
  const followUp = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
  fireEvent.keyDown(followUp, { key: 'Enter' })
  expect(send).toHaveBeenLastCalledWith(draft, 'tool-creation')

  fireEvent.click(screen.getByRole('button', { name: '退出创建工具模式' }))
  expect(followUp.value).toBe(draft)
  fireEvent.keyDown(followUp, { key: 'Enter' })
  expect(send).toHaveBeenLastCalledWith(draft)
})

it.each(['code', 'work'] as const)('%s opens tool management from the composer menu', mode => {
  const openTools = vi.fn()
  render(<ChatPanel {...props(mode)} hasApiKey onOpenTools={openTools} />)
  const plus = screen.getByRole('button', { name: '添加和设置' })

  for (const [label, destination] of [
    ['我的工具', 'production'],
    ['可安装工具', 'packages'],
  ]) {
    fireEvent.click(plus)
    fireEvent.click(screen.getByRole('menuitem', { name: label }))
    expect(openTools).toHaveBeenLastCalledWith(destination)
    expect(screen.queryByRole('menu')).toBeNull()
  }
  expect(openTools).toHaveBeenCalledTimes(2)
})

it.each(['code', 'work'] as const)('%s shows only a sent receipt and offers the same one-turn and retract controls', async mode => {
  const skip = vi.fn()
  const client = vi.fn<Parameters<CliPolicyClient>, ReturnType<CliPolicyClient>>(async action => action.action === 'receipt'
    ? { status: 'sent', receiptId: 'sent-1', generation: 'current', instructions: ['Follow the structure.'], turnId: 'turn', attemptId: 'attempt' }
    : { status: 'retracted' })
  function ReceiptChat() {
    const view = usePolicyReceipt({ client, running: false, refresh: 0, skipPending: false, onSkip: skip })
    return <ChatPanel {...props(mode)} hasApiKey learningReceiptSlot={<SentPolicyReceipt view={view} />} />
  }
  const view = render(<ReceiptChat />)

  fireEvent.click(await screen.findByText('已发送协作偏好'))
  expect(screen.getByText('Follow the structure.')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '仅下次发送跳过' }))
  expect(skip).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByRole('button', { name: '撤回偏好' }))
  await waitFor(() => expect(client).toHaveBeenCalledWith({ action: 'retract', receiptId: 'sent-1', generation: 'current' }))
  expect(await screen.findByText('已撤回，下次相关任务将跳过这条偏好。')).toBeTruthy()
  expect(screen.queryByText('已发送协作偏好')).toBeNull()
  view.unmount()
})


it.each(['code', 'work'] as const)('%s shows compaction only while the conversation has active progress', mode => {
  const user: ChatMessage = { id: 'initial', kind: 'text', role: 'user', text: 'First request', createdAt: 1000 }
  const pending = applyEvents([user], [
    { type: 'context_usage', seq: 1, ts: 1100, tokens: 60000, contextWindow: 128000 },
    { type: 'compaction_trigger', seq: 2, ts: 1200, trigger: 'auto', preTokens: 60000, postTokens: 0 },
  ])
  const panel = props(mode)
  const renderPanel = (messages: readonly ChatMessage[], running: boolean) => (
    <ChatPanel {...panel} messages={messages} workMessages={messages} running={running} workRunning={running}
      contextUsed={60000} compactAvailable workCompactAvailable />
  )
  const view = render(renderPanel(pending, true))
  expect(screen.getByRole('button', { name: '正在压缩上下文' })).toBeTruthy()

  view.rerender(renderPanel(pending, false))
  expect(screen.queryByRole('button', { name: '正在压缩上下文' })).toBeNull()
  expect(screen.getByRole('button', { name: '点击压缩上下文' })).toBeTruthy()

  const next: ChatMessage = { ...user, id: 'next', text: 'Next request', createdAt: 2000 }
  view.rerender(renderPanel([...pending, next], true))
  expect(screen.queryByRole('button', { name: '正在压缩上下文' })).toBeNull()

  const inProgress = applyEvents([...pending, next], [
    { type: 'compaction_trigger', seq: 3, ts: 2400, trigger: 'auto', preTokens: 70000, postTokens: 0 },
    { type: 'compact', seq: 4, ts: 2050, kind: 'after', reason: 'auto', tokensBefore: 60000, tokensAfter: 20000 },
  ])
  view.rerender(renderPanel(inProgress, true))
  expect(screen.getByRole('button', { name: '正在压缩上下文' })).toBeTruthy()

  const failed = applyEvents(inProgress, [
    { type: 'compact', seq: 5, ts: 2500, kind: 'after', reason: 'fixture failure', status: 'failed' },
  ])
  view.rerender(renderPanel(failed, true))
  expect(screen.queryByRole('button', { name: '正在压缩上下文' })).toBeNull()
})

it.each(['code', 'work'] as const)('%s changes startup feedback when the native runtime is ready', mode => {
  const panel = props(mode)
  const user: ChatMessage = { id: 'u-ready', kind: 'text', role: 'user', text: 'question', createdAt: 100 }
  const renderPanel = (messages: readonly ChatMessage[]) => <ChatPanel {...panel} messages={messages} workMessages={messages} running workRunning />
  const view = render(renderPanel([user]))
  expect(screen.getAllByText('正在准备…').length).toBeGreaterThan(0)
  const ready = applyEvents([user], [{ type: 'loop_start', seq: 1, ts: 200, sessionId: 's', model: 'fixture', promptSummary: '', tools: [] }])
  view.rerender(renderPanel(ready))
  expect(screen.queryByText('正在准备…')).toBeNull()
  expect(screen.getAllByText('等待模型响应…').length).toBeGreaterThan(0)
  expect(screen.queryByText('运行提示')).toBeNull()
})

it.each(['code', 'work'] as const)('%s renders the shared queued-message rail with pause and per-item actions', mode => {
  const sendNow = vi.fn()
  const remove = vi.fn()
  const resume = vi.fn()
  render(<ChatPanel {...props(mode)} hasApiKey running workRunning
    queuedMessages={[{ id: 'a', text: '排队一' }, { id: 'b', text: '排队二' }]} queuePaused
    onSendQueuedNow={sendNow} onDeleteQueued={remove} onResumeQueue={resume} />)

  const rail = screen.getByRole('region', { name: '排队消息' })
  expect(rail.textContent).toContain('队列已暂停，因为你刚才打断了任务')
  fireEvent.click(screen.getByRole('button', { name: '立即发送第 1 条排队消息' }))
  expect(sendNow).toHaveBeenCalledWith('a')
  fireEvent.click(screen.getByRole('button', { name: '删除第 2 条排队消息' }))
  expect(remove).toHaveBeenCalledWith('b')
  fireEvent.click(screen.getByRole('button', { name: '继续' }))
  expect(resume).toHaveBeenCalledOnce()
})
