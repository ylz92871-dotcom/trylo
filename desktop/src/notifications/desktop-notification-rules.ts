// Trylo Desktop — pure desktop-notification projections.
//
// Decides what a native OS toast says from domain state only: pending
// approvals, pending input requests, and run terminals. No React, timers or
// Tauri calls live here, so the rules stay directly testable.

import type { WorkspaceConversationHistory } from '../host-adapter/conversation-history';
import type { ChatMessage } from '../components/chat/types';
import type {
  DesktopNotificationRequest,
  DesktopNotificationTarget,
} from '../host-adapter/desktop-notification';
import type { CodePermissionRequest } from '../runtime/code-permission-registry';
import type { CodeRunOutcome } from '../runtime/code-run-lifecycle';
import type { ResultMode } from '../results/result-scope';

export interface PendingQuestion {
  readonly requestId: string;
  readonly projectKey: string;
  readonly conversationId: string;
  readonly conversationTitle: string;
  readonly prompt: string;
  readonly questionCount: number;
}

export interface RunFinishedNotificationInput {
  readonly projectKey: string;
  readonly conversationId: string;
  readonly runId: string;
  readonly mode: ResultMode;
  readonly outcome: CodeRunOutcome;
  readonly conversationTitle: string;
  readonly snippet?: string;
  readonly failureDetail?: string;
}

const MAX_BODY_CHARS = 160;

/** Collapse whitespace and cap a single-line text at `max` characters. */
export function summarize(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max).trimEnd()}…`;
}

export function conversationTitleOf(
  history: WorkspaceConversationHistory | undefined,
  conversationId: string,
): string {
  const title = history?.conversations[conversationId]?.session.title?.trim();
  return title ? summarize(title, 36) : '未命名会话';
}

/** Pending `input_request` cards across every loaded conversation. Resolved,
 *  dismissed and duplicate rows never produce a second question. */
export function collectPendingQuestions(
  histories: Readonly<Record<string, WorkspaceConversationHistory>>,
): readonly PendingQuestion[] {
  const seen = new Set<string>();
  const pending: PendingQuestion[] = [];
  for (const [projectKey, history] of Object.entries(histories)) {
    for (const [conversationId, record] of Object.entries(history.conversations)) {
      for (const message of record.messages) {
        if (message.kind !== 'input_request' || message.status !== 'pending') continue;
        if (seen.has(message.requestId)) continue;
        seen.add(message.requestId);
        const first = message.questions[0];
        const prompt = summarize(first?.question || first?.header || '等待你的回答', 90);
        pending.push({
          requestId: message.requestId,
          projectKey,
          conversationId,
          conversationTitle: conversationTitleOf(history, conversationId),
          prompt,
          questionCount: Math.max(1, message.questions.length),
        });
      }
    }
  }
  return pending;
}

/** Last finished assistant reply text — the line that tells the user what
 *  the run actually delivered. Partial bubbles are skipped. */
export function latestAssistantSnippet(messages: readonly ChatMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.kind !== 'text' || message.role !== 'assistant') continue;
    if (message.partial === true) continue;
    const text = summarize(message.text, 90);
    if (text) return text;
  }
  return undefined;
}

/** Authoritative failure message recorded for the conversation, if any. */
export function latestFailureDetail(messages: readonly ChatMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.kind !== 'error') continue;
    const detail = summarize(message.userMessage, 90);
    if (detail) return detail;
  }
  return undefined;
}

function approvalSummary(request: CodePermissionRequest): string {
  const preview = request.preview;
  const title =
    preview?.title?.trim() || request.title?.trim() || `${request.toolName} 请求批准`;
  const detail =
    preview?.kind === 'command'
      ? preview.command?.split('\n')[0]
      : preview?.target ?? preview?.actionLabel;
  return summarize(detail ? `${title} · ${summarize(detail, 50)}` : title, 110);
}

export function buildApprovalNotification(
  request: CodePermissionRequest,
  conversationTitle: string,
): DesktopNotificationRequest {
  const target: DesktopNotificationTarget = {
    projectKey: request.projectKey,
    conversationId: request.conversationId,
  };
  return {
    id: `approval:${request.requestId}`,
    title: '需要你的批准',
    body: summarize(`${conversationTitle} · ${approvalSummary(request)}`, MAX_BODY_CHARS),
    target,
  };
}

export function buildQuestionNotification(question: PendingQuestion): DesktopNotificationRequest {
  const title =
    question.questionCount > 1
      ? `${question.questionCount} 个问题等你回答`
      : '有一个问题等你回答';
  return {
    id: `question:${question.requestId}`,
    title,
    body: summarize(`${question.conversationTitle} · ${question.prompt}`, MAX_BODY_CHARS),
    target: {
      projectKey: question.projectKey,
      conversationId: question.conversationId,
    },
  };
}

export function buildRunFinishedNotification(
  input: RunFinishedNotificationInput,
): DesktopNotificationRequest | null {
  if (input.outcome === 'cancelled') return null;

  let title: string;
  let detail: string;
  if (input.outcome === 'completed') {
    title = '任务完成';
    detail = input.snippet || (input.mode === 'work' ? 'Work 任务已完成' : '已回复');
  } else if (input.outcome === 'failed') {
    title = '任务失败';
    detail = input.failureDetail || input.snippet || '本轮没有完成';
  } else {
    title = '任务意外中断';
    detail = input.failureDetail || '运行进程已退出';
  }
  return {
    id: `run:${input.runId}`,
    title,
    body: summarize(`${input.conversationTitle} · ${detail}`, MAX_BODY_CHARS),
    target: {
      projectKey: input.projectKey,
      conversationId: input.conversationId,
    },
  };
}