import type { CodeRunLifecycleObserver } from '../../runtime/code-run-lifecycle';
import type { RuntimeResultScope } from '../../results/result-scope';
import type { WorkspaceConversationHistory } from '../../host-adapter/conversation-history';
import { applyGeneratedConversationTitle } from '../../host-adapter/conversation-history';

export type ConversationTitleUpdate = (
  scope: RuntimeResultScope,
  update: (history: WorkspaceConversationHistory) => WorkspaceConversationHistory,
) => void;

/**
 * Applies the CLI title layer's `session_title` events to the conversation
 * that produced them. Manual renames stay authoritative in the history owner;
 * this observer only forwards the generated text through that same guard.
 */
export function createSessionTitleObserver(update: ConversationTitleUpdate): CodeRunLifecycleObserver {
  return {
    onRunStarted() {},
    onEvents(scope, events) {
      for (const event of events) {
        if (event.type !== 'session_title') continue;
        update(scope, (history) => applyGeneratedConversationTitle(history, scope.conversationId, event.title));
      }
    },
    onRunTerminal() {},
  };
}