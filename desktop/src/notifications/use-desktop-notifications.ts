// Trylo Desktop — App wiring for desktop notifications.
//
// One hook binds the center to the app's real state owners: pending
// approvals, pending questions (scanned from conversation histories), run
// terminals recorded by the lifecycle observer, and click activation. App
// keeps ownership of navigation, queues and run state; this hook only reads
// them through typed callbacks.

import { useEffect, useMemo, useReducer, useRef } from 'react';
import type { WorkspaceConversationHistory } from '../host-adapter/conversation-history';
import {
  subscribeDesktopNotificationActivation,
  type DesktopNotificationTarget,
} from '../host-adapter/desktop-notification';
import type { CodePermissionRequest } from '../runtime/code-permission-registry';
import type { DesktopNotificationSettings } from '../settings/desktop-notifications';
import type { DesktopNotificationCenter } from './desktop-notification-center';
import {
  collectPendingQuestions,
  conversationTitleOf,
  latestAssistantSnippet,
  latestFailureDetail,
} from './desktop-notification-rules';

export interface DesktopNotificationWiringOptions {
  readonly center: DesktopNotificationCenter;
  readonly settings: DesktopNotificationSettings;
  readonly histories: Readonly<Record<string, WorkspaceConversationHistory>>;
  readonly pendingApprovals: readonly CodePermissionRequest[];
  readonly windowFocused: boolean;
  readonly isConversationRunning: (projectKey: string, conversationId: string) => boolean;
  readonly hasQueuedFollowUp: (projectKey: string, conversationId: string) => boolean;
  readonly onActivate: (target: DesktopNotificationTarget) => void;
}

/** A window is foreground only while visible and focused — the same rule the
 *  companion uses to decide when the desktop UI owns approvals. */
export function isDesktopForeground(windowFocused: boolean): boolean {
  if (!windowFocused) return false;
  if (typeof document === 'undefined') return true;
  return document.visibilityState === 'visible' && !document.hidden && document.hasFocus();
}

export function useDesktopNotifications(options: DesktopNotificationWiringOptions): void {
  const { center, settings, histories, pendingApprovals, windowFocused } = options;
  const [, bumpTerminal] = useReducer((count: number) => count + 1, 0);
  const [foregroundTick, bumpForeground] = useReducer((count: number) => count + 1, 0);
  const latest = useRef(options);
  latest.current = options;
  const pendingQuestions = useMemo(() => collectPendingQuestions(histories), [histories]);

  useEffect(() => center.subscribeTerminal(bumpTerminal), [center]);

  useEffect(() => {
    const onForegroundChange = (): void => bumpForeground();
    window.addEventListener('focus', onForegroundChange);
    window.addEventListener('blur', onForegroundChange);
    document.addEventListener('visibilitychange', onForegroundChange);
    return () => {
      window.removeEventListener('focus', onForegroundChange);
      window.removeEventListener('blur', onForegroundChange);
      document.removeEventListener('visibilitychange', onForegroundChange);
    };
  }, []);

  useEffect(
    () =>
      subscribeDesktopNotificationActivation((request) => {
        if (request.target) latest.current.onActivate(request.target);
      }),
    [],
  );

  // Pending attention items notify as soon as policy allows: immediately
  // while backgrounded, or once the window moves to the background.
  useEffect(() => {
    const live = latest.current;
    const foreground = isDesktopForeground(live.windowFocused);
    center.syncApprovals(
      live.pendingApprovals,
      (request) => conversationTitleOf(live.histories[request.projectKey], request.conversationId),
      live.settings,
      foreground,
    );
    center.syncQuestions(pendingQuestions, live.settings, foreground);
  }, [center, foregroundTick, pendingApprovals, pendingQuestions, settings, windowFocused]);

  // Run terminals drain after the transcript commit from the same event batch
  // has rendered, so snippets and outcomes read the authoritative record.
  useEffect(() => {
    const terminals = center.drainRunTerminals();
    if (terminals.length === 0) return;

    const live = latest.current;
    const foreground = isDesktopForeground(live.windowFocused);
    const questions = collectPendingQuestions(live.histories);
    for (const notice of terminals) {
      const { projectKey, conversationId } = notice.scope;
      const history = live.histories[projectKey];
      const messages = history?.conversations[conversationId]?.messages ?? [];
      center.deliverRunTerminal(
        notice,
        {
          conversationTitle: conversationTitleOf(history, conversationId),
          snippet: latestAssistantSnippet(messages),
          failureDetail: latestFailureDetail(messages),
          conversationBusy: live.isConversationRunning(projectKey, conversationId),
          hasQueuedFollowUp: live.hasQueuedFollowUp(projectKey, conversationId),
          hasPendingAttention:
            live.pendingApprovals.some(
              (request) =>
                request.projectKey === projectKey && request.conversationId === conversationId,
            ) ||
            questions.some(
              (question) =>
                question.projectKey === projectKey && question.conversationId === conversationId,
            ),
        },
        live.settings,
        foreground,
      );
    }
  });
}