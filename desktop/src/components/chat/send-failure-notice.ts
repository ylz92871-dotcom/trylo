import type { ChatMessage, NoticeMessage } from './types'
import { finalizeTurnTimer } from './turn-timer'
import { TurnNotStartedError } from '../../runtime/turn-not-started-error'

export function recordSendFailure(
  messages: readonly ChatMessage[], turnId: string, now: number, error: unknown,
): ChatMessage[] {
  const notice: NoticeMessage = {
    id: `send-failure:${turnId}`, kind: 'notice', role: 'system', turnId, createdAt: now,
    text: error instanceof Error ? error.message : String(error),
    sendFailure: error instanceof TurnNotStartedError ? 'not_sent' : 'unconfirmed',
  }
  const timed = finalizeTurnTimer(messages, turnId, now, 'failed')
  return [...timed.filter(message => message.id !== notice.id), notice]
}

/** Earlier Work builds stored preparation failures as task errors. */
export function sendFailureOf(message: ChatMessage): Pick<NoticeMessage, 'text' | 'turnId' | 'sendFailure'> | undefined {
  if (message.kind === 'notice' && message.sendFailure) return message
  if (message.kind !== 'error' || typeof message.diagnosticId !== 'string' ||
    typeof message.userMessage !== 'string' || !message.diagnosticId.startsWith('work-send-failed:')) return undefined

  const text = message.userMessage.replace(/^发送失败：/, '')
  return {
    text, turnId: message.diagnosticId.slice('work-send-failed:'.length),
    sendFailure: text.startsWith('会话恢复检查未完成') ? 'not_sent' : 'unconfirmed',
  }
}
