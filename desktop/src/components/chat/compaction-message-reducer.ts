import type { ChatMessage, CompactionMessage, NoticeMessage } from './types';
import type { CompactEvent, CompactionTriggerEvent } from '../../host-adapter/loop-events';
import { eventMessageId, lastUserIndex } from './message-identity';

export function isPendingCompactionNotice(message: ChatMessage): message is NoticeMessage {
  return message.kind === 'notice' && message.text.startsWith('Compacting context');
}

function endsCompactionProgress(message: ChatMessage): boolean {
  return message.kind === 'compaction'
    || (message.kind === 'notice' && message.text.startsWith('上下文压缩未完成：'))
    || (message.kind === 'turn' && message.usageScope === 'run' && message.status !== 'running');
}

/** Only the current run can put a progress indicator on the composer or timeline. */
export function activeCompactionNotice(messages: readonly ChatMessage[], running: boolean): NoticeMessage | undefined {
  if (!running) return undefined;
  const boundary = lastUserIndex(messages);
  let latest: NoticeMessage | undefined;
  let endedAt = Number.NEGATIVE_INFINITY;
  for (let index = boundary + 1; index < messages.length; index++) {
    const message = messages[index]!;
    if (endsCompactionProgress(message)) endedAt = Math.max(endedAt, message.createdAt);
    if (isPendingCompactionNotice(message) && (latest === undefined || message.createdAt >= latest.createdAt)) latest = message;
  }
  return latest && latest.createdAt > endedAt ? latest : undefined;
}

export function clearCompactionProgress(messages: ChatMessage[], at: number): ChatMessage[] {
  const boundary = lastUserIndex(messages);
  return messages.filter((message, index) => index <= boundary || message.createdAt > at || !isPendingCompactionNotice(message));
}

export function applyCompactionTrigger(messages: ChatMessage[], event: CompactionTriggerEvent): ChatMessage[] {
  const boundary = lastUserIndex(messages);
  // Replay cannot reopen a settled operation or attach an old trigger to a newer request.
  const user = messages[boundary];
  if ((user && user.createdAt > event.ts) || messages.slice(boundary + 1).some(message =>
    endsCompactionProgress(message) && message.createdAt >= event.ts)) return messages;
  const existing = messages.findIndex((message, index) => index > boundary && isPendingCompactionNotice(message));
  if (existing >= 0 && messages[existing]!.createdAt > event.ts) return messages;
  const notice: ChatMessage = {
    id: existing >= 0 ? messages[existing]!.id : eventMessageId(messages, event, 'compact-pending'),
    kind: 'notice', role: 'system', createdAt: event.ts,
    turnId: messages[boundary]?.id,
    text: `Compacting context (${formatK(event.preTokens)} → ${formatK(event.postTokens)})…`,
  };
  return existing < 0 ? [...messages, notice]
    : messages.map((message, index) => index === existing ? notice : message);
}

export function applyCompact(messages: ChatMessage[], event: CompactEvent): ChatMessage[] {
  const boundary = lastUserIndex(messages);
  if (event.status === 'failed') return [...clearCompactionProgress(messages, event.ts), {
    id: eventMessageId(messages, event, 'compact-failed'), kind: 'notice', role: 'system', createdAt: event.ts,
    text: `上下文压缩未完成：${event.reason}`, turnId: messages[boundary]?.id,
  }];
  const duplicate = messages.slice(boundary + 1).some(message => message.kind === 'compaction'
    && message.tokensBefore === event.tokensBefore && message.tokensAfter === event.tokensAfter
    && message.reason === event.reason);
  if (duplicate) return clearCompactionProgress(messages, event.ts);
  const compaction: CompactionMessage = {
    id: eventMessageId(messages, event, 'compact'), kind: 'compaction', role: 'system',
    createdAt: event.ts, turnId: messages[boundary]?.id,
    reason: event.reason, tokensBefore: event.tokensBefore, tokensAfter: event.tokensAfter,
    ...(event.requestContext ? { requestContext: true } : {}),
  };
  let replacement = -1;
  const output: ChatMessage[] = [];
  messages.forEach((message, index) => {
    if (index > boundary && message.createdAt <= event.ts && isPendingCompactionNotice(message)) replacement = output.length;
    else output.push(message);
  });
  if (replacement < 0) return [...output, compaction];
  output.splice(replacement, 0, compaction);
  return output;
}

function formatK(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '—';
  if (value < 1_000) return String(Math.round(value));
  if (value < 1_000_000) return `${Math.round(value / 1_000)}k`;
  return `${Math.round(value / 1_000_000)}M`;
}
