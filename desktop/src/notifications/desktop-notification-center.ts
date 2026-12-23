// Trylo Desktop — desktop notification center.
//
// Owns dedupe and delivery policy for native OS toasts. App feeds it pending
// approvals/questions and records run terminals through `lifecycle`; the
// center decides whether a toast is due right now (master switch, event
// family, foreground rule) and calls the injected deliver port exactly once
// per event identity.

import type { DesktopNotificationRequest } from '../host-adapter/desktop-notification';
import type { CodePermissionRequest } from '../runtime/code-permission-registry';
import type { CodeRunLifecycleObserver, CodeRunOutcome } from '../runtime/code-run-lifecycle';
import type { RuntimeResultScope } from '../results/result-scope';
import {
  desktopNotificationAllowed,
  type DesktopNotificationSettings,
} from '../settings/desktop-notifications';
import {
  buildApprovalNotification,
  buildQuestionNotification,
  buildRunFinishedNotification,
  type PendingQuestion,
} from './desktop-notification-rules';

export interface RunTerminalNotice {
  readonly scope: RuntimeResultScope;
  readonly outcome: CodeRunOutcome;
}

/** Transcript facts read once the terminal's state batch has committed. */
export interface RunTerminalContext {
  readonly conversationTitle: string;
  readonly snippet?: string;
  readonly failureDetail?: string;
  /** A follow-up turn is already running in this conversation. */
  readonly conversationBusy: boolean;
  /** A queued message will auto-dispatch another turn. */
  readonly hasQueuedFollowUp: boolean;
  /** An approval or question in this conversation already notifies. */
  readonly hasPendingAttention: boolean;
}

export interface DesktopNotificationCenterOptions {
  readonly deliver: (request: DesktopNotificationRequest) => void;
}

const MAX_REMEMBERED_RUNS = 200;

export class DesktopNotificationCenter {
  private readonly deliverFn: (request: DesktopNotificationRequest) => void;
  private readonly notifiedApprovals = new Set<string>();
  private readonly notifiedQuestions = new Set<string>();
  private readonly notifiedRuns = new Set<string>();
  private readonly terminals: RunTerminalNotice[] = [];
  private readonly terminalListeners = new Set<() => void>();

  /** App composes this into both the Code and Work lifecycle chains. */
  readonly lifecycle: CodeRunLifecycleObserver = {
    onRunStarted() {},
    onEvents() {},
    onRunTerminal: (scope, outcome) => {
      this.recordRunTerminal(scope, outcome);
    },
  };

  constructor(options: DesktopNotificationCenterOptions) {
    this.deliverFn = options.deliver;
  }

  /** Record a finished run; the wiring hook drains it after React commits the
   *  transcript update from the same event batch. */
  recordRunTerminal(scope: RuntimeResultScope, outcome: CodeRunOutcome): void {
    this.terminals.push({ scope, outcome });
    for (const listener of [...this.terminalListeners]) listener();
  }

  subscribeTerminal(listener: () => void): () => void {
    this.terminalListeners.add(listener);
    return () => {
      this.terminalListeners.delete(listener);
    };
  }

  drainRunTerminals(): readonly RunTerminalNotice[] {
    return this.terminals.splice(0, this.terminals.length);
  }

  /** Deliver toasts for pending approvals that policy allows now. Items seen
   *  while foregrounded stay unnotified so they still alert when the window
   *  moves to the background. */
  syncApprovals(
    requests: readonly CodePermissionRequest[],
    conversationTitle: (request: CodePermissionRequest) => string,
    settings: DesktopNotificationSettings,
    foreground: boolean,
  ): void {
    pruneTo(this.notifiedApprovals, requests.map((request) => request.requestId));
    if (!settings.approvals || !desktopNotificationAllowed(settings, foreground)) return;

    for (const request of requests) {
      if (this.notifiedApprovals.has(request.requestId)) continue;
      this.notifiedApprovals.add(request.requestId);
      this.deliverFn(buildApprovalNotification(request, conversationTitle(request)));
    }
  }

  syncQuestions(
    questions: readonly PendingQuestion[],
    settings: DesktopNotificationSettings,
    foreground: boolean,
  ): void {
    pruneTo(this.notifiedQuestions, questions.map((question) => question.requestId));
    if (!settings.inputRequests || !desktopNotificationAllowed(settings, foreground)) return;

    for (const question of questions) {
      if (this.notifiedQuestions.has(question.requestId)) continue;
      this.notifiedQuestions.add(question.requestId);
      this.deliverFn(buildQuestionNotification(question));
    }
  }

  deliverRunTerminal(
    notice: RunTerminalNotice,
    context: RunTerminalContext,
    settings: DesktopNotificationSettings,
    foreground: boolean,
  ): void {
    const key = `${notice.scope.projectKey}/${notice.scope.conversationId}/${notice.scope.runId}`;
    if (this.notifiedRuns.has(key)) return;
    this.rememberRun(key);

    if (!settings.runFinished || !desktopNotificationAllowed(settings, foreground)) return;
    // A follow-up turn, queued message or pending question/approval already
    // owns the user's attention; the run toast would only double-notify.
    if (context.conversationBusy || context.hasQueuedFollowUp || context.hasPendingAttention) return;

    const request = buildRunFinishedNotification({
      projectKey: notice.scope.projectKey,
      conversationId: notice.scope.conversationId,
      runId: notice.scope.runId,
      mode: notice.scope.mode,
      outcome: notice.outcome,
      conversationTitle: context.conversationTitle,
      snippet: context.snippet,
      failureDetail: context.failureDetail,
    });
    if (request) this.deliverFn(request);
  }

  private rememberRun(key: string): void {
    this.notifiedRuns.add(key);
    while (this.notifiedRuns.size > MAX_REMEMBERED_RUNS) {
      const oldest = this.notifiedRuns.values().next().value;
      if (oldest === undefined) break;
      this.notifiedRuns.delete(oldest);
    }
  }
}

function pruneTo(remembered: Set<string>, pendingIds: readonly string[]): void {
  if (remembered.size === 0) return;
  const pending = new Set(pendingIds);
  for (const id of remembered) {
    if (!pending.has(id)) remembered.delete(id);
  }
}