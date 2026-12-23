import { describe, expect, it } from 'vitest';
import { TryloV1EventAdapter } from './trylo-v1-event-adapter';
import { parseCliV1Event } from './trylo-v1-protocol';
import {
  applyGeneratedConversationTitle,
  createConversation,
  emptyWorkspaceHistory,
  renameConversation,
  updateConversationMessages,
} from './conversation-history';
import type { WorkspaceConversationHistory } from './conversation-history';
import type { RuntimeResultScope } from '../results/result-scope';
import { createSessionTitleObserver } from '../components/chat/session-title-observer';

describe('session_title protocol frame', () => {
  it('parses a well-formed frame and rejects empty or mistyped fields', () => {
    const ok = parseCliV1Event(JSON.stringify({ type: 'session_title', sessionId: 's1', title: '整理会话标题' }));
    expect(ok.ok).toBe(true);
    if (ok.ok && ok.event.type === 'session_title') {
      expect(ok.event.title).toBe('整理会话标题');
      expect(ok.event.sessionId).toBe('s1');
    }
    expect(parseCliV1Event(JSON.stringify({ type: 'session_title', sessionId: 's1', title: '   ' })).ok).toBe(false);
    expect(parseCliV1Event(JSON.stringify({ type: 'session_title', sessionId: 's1' })).ok).toBe(false);
    expect(parseCliV1Event(JSON.stringify({ type: 'session_title', title: 'x' })).ok).toBe(false);
  });

  it('projects the title for the running session, before the terminal frame', () => {
    const adapter = new TryloV1EventAdapter();
    expect(adapter.feed(JSON.stringify({ type: 'session_title', sessionId: 's1', title: '抢跑标题' }))).toEqual([]);
    const started = adapter.feed(JSON.stringify({
      type: 'run_start', sessionId: 's1', turnId: 't1', providerId: 'openai-compatible', model: 'm',
    }));
    expect(started.some(event => event.type === 'loop_start')).toBe(true);

    const projected = adapter.feed(JSON.stringify({ type: 'session_title', sessionId: 's1', title: ' 整理会话标题 ' }));
    const title = projected.find(event => event.type === 'session_title');
    expect(title).toBeDefined();
    expect(title && title.type === 'session_title' ? title.title : undefined).toBe('整理会话标题');

    expect(adapter.feed(JSON.stringify({ type: 'session_title', sessionId: 'other', title: '别的会话' }))).toEqual([]);

    const terminal = adapter.feed(JSON.stringify({
      type: 'run_result', status: 'completed', finishReason: 'stop', sessionId: 's1', turnId: 't1', iterations: 1,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, durationMs: 1, lastMessage: 'done',
    }));
    expect(terminal.some(event => event.type === 'loop_end')).toBe(true);
    expect(adapter.feed(JSON.stringify({ type: 'session_title', sessionId: 's1', title: '迟到的标题' }))).toEqual([]);
  });
});

describe('session title observer', () => {
  it('applies generated titles through the history owner and respects manual renames', () => {
    const created = createConversation(emptyWorkspaceHistory(), { kind: 'code', now: 100 });
    const id = created.session.id;
    let history: WorkspaceConversationHistory = updateConversationMessages(created.history, id, [
      { id: 'u1', kind: 'text', role: 'user', text: '帮我制作一个介绍长沙的PPT', createdAt: 100 },
    ], 100);
    const scope = { projectRoot: 'C:/work/demo', conversationId: id } as RuntimeResultScope;
    const observer = createSessionTitleObserver((_scope, update) => {
      history = update(history);
    });
    const event = { seq: 2, ts: 2, type: 'session_title' as const, title: '制作长沙介绍 PPT' };

    observer.onEvents(scope, [event]);
    expect(history.conversations[id]!.session.title).toBe('制作长沙介绍 PPT');
    expect(history.conversations[id]!.session.titleSource).toBe('generated');

    history = renameConversation(history, id, '长沙路演 PPT', 150);
    observer.onEvents(scope, [{ ...event, title: '另一个自动标题' }]);
    expect(history.conversations[id]!.session.title).toBe('长沙路演 PPT');
    expect(history.conversations[id]!.session.titleSource).toBe('manual');

    expect(applyGeneratedConversationTitle(history, 'missing', 'x')).toBe(history);
  });
});