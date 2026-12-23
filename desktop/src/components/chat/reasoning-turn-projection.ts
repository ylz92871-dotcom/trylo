import { compactionNoticePresentation } from './CompactionCard';
import type {
  ChatMessage,
  CompactionMessage,
  NoticeMessage,
  TextMessage,
  ThinkingMessage,
  ToolMessage,
} from './types';

export type ProcessMessage = ThinkingMessage | ToolMessage;
export type ReasoningEntry = ThinkingMessage | ToolMessage | TextMessage;
export type SideBlockEntry =
  | ThinkingMessage
  | ToolMessage
  | TextMessage
  | CompactionMessage
  | NoticeMessage;

export interface SideModeTurnPartition {
  /** Index in `turnMsgs` of the first process/compaction entry, or -1 if none. */
  readonly firstProcessIndex: number;
  /** Index in `turnMsgs` of the last thinking/tool entry, or -1 if none. */
  readonly lastProcessIndex: number;
  /** Whether the turn has a trailing assistant answer after the last process step. */
  readonly hasTrailingAssistantText: boolean;
  /** Settled entries (thinking + moved narrations + tools + compactions) for the turn's left process block. */
  readonly sideBlockEntries: readonly SideBlockEntry[];
  /** Chronological thinking + intermediate narration + tool entries for the right panel. */
  readonly sideEntries: readonly ReasoningEntry[];
  /** Message ids hidden from the outer left list because they live inside SideTurnProcessBlock. */
  readonly movedNarrationIds: ReadonlySet<string>;
}

function isAssistantText(message: ChatMessage | undefined): message is TextMessage {
  return message?.kind === 'text' && message.role === 'assistant';
}

function isProcessMessage(message: ChatMessage | undefined): message is ProcessMessage {
  return message?.kind === 'thinking' || message?.kind === 'tool';
}

function isCompactionEntry(
  message: ChatMessage | undefined,
): message is CompactionMessage | NoticeMessage {
  if (!message) return false;
  if (message.kind === 'compaction') return true;
  if (message.kind === 'notice' && compactionNoticePresentation(message.text) !== null) return true;
  return false;
}

function settleProcessEntry<T extends SideBlockEntry>(entry: T, turnActive: boolean): T {
  if (
    !turnActive &&
    entry.kind === 'tool' &&
    (entry.status === 'running' || entry.status === 'pending')
  ) {
    return { ...entry, status: 'interrupted' as const };
  }
  return entry;
}

/**
 * Partition a single conversation turn for `'side'` reasoning display mode.
 *
 * In `'side'` mode, the left process block integrates chronological thinking summaries,
 * readable pre-tool process narrations, grouped tool operations, and context compactions
 * in one bounded block above the final assistant reply.
 */
export function partitionSideModeTurn(
  turnMsgs: readonly ChatMessage[],
  turnActive: boolean,
): SideModeTurnPartition {
  let firstProcessIndex = -1;
  let lastProcessIndex = -1;
  let firstBlockItemIndex = -1;
  for (let index = 0; index < turnMsgs.length; index += 1) {
    const message = turnMsgs[index];
    if (isProcessMessage(message)) {
      if (firstProcessIndex === -1) firstProcessIndex = index;
      lastProcessIndex = index;
      if (firstBlockItemIndex === -1) firstBlockItemIndex = index;
    } else if (isCompactionEntry(message) && firstBlockItemIndex === -1) {
      firstBlockItemIndex = index;
    }
  }

  if (firstProcessIndex === -1) {
    return {
      firstProcessIndex: -1,
      lastProcessIndex: -1,
      hasTrailingAssistantText: false,
      sideBlockEntries: [],
      sideEntries: [],
      movedNarrationIds: new Set(),
    };
  }

  let hasTrailingAssistantText = false;
  let hasTrailingOutcomeRow = false;
  for (let index = lastProcessIndex + 1; index < turnMsgs.length; index += 1) {
    const message = turnMsgs[index];
    if (!message) continue;
    if (isAssistantText(message)) hasTrailingAssistantText = true;
    if (
      message.kind === 'error' ||
      message.kind === 'notice' ||
      message.kind === 'command' ||
      message.kind === 'deliverable' ||
      message.kind === 'artifact' ||
      message.kind === 'approval'
    ) {
      if (!isCompactionEntry(message)) hasTrailingOutcomeRow = true;
    }
  }

  const preProcessAssistantTextIndices: number[] = [];
  for (let index = 0; index < lastProcessIndex; index += 1) {
    if (isAssistantText(turnMsgs[index])) preProcessAssistantTextIndices.push(index);
  }

  const hasErrorOrInterrupted = turnMsgs.some(
    (entry) =>
      entry.kind === 'tool' && (entry.status === 'error' || entry.status === 'interrupted'),
  );

  // Safety fallback: if a turn finished cleanly with no trailing final reply and no
  // trailing outcome card, keep its last assistant text in the main chat so the turn
  // never appears silently blank.
  const keepLastPreProcessTextIndex =
    !turnActive &&
    !hasTrailingAssistantText &&
    !hasTrailingOutcomeRow &&
    !hasErrorOrInterrupted &&
    preProcessAssistantTextIndices.length > 0
      ? preProcessAssistantTextIndices.at(-1)
      : undefined;

  const movedNarrationIds = new Set<string>();
  const sideEntries: ReasoningEntry[] = [];
  const sideBlockEntries: SideBlockEntry[] = [];

  for (let index = 0; index < turnMsgs.length; index += 1) {
    const message = turnMsgs[index];
    if (!message) continue;

    if (isProcessMessage(message)) {
      const settled = settleProcessEntry(message, turnActive);
      sideBlockEntries.push(settled);
      if (index <= lastProcessIndex) sideEntries.push(settled);
    } else if (isAssistantText(message) && index < lastProcessIndex && index !== keepLastPreProcessTextIndex) {
      movedNarrationIds.add(message.id);
      sideBlockEntries.push(message);
      sideEntries.push(message);
    } else if (isCompactionEntry(message)) {
      // Merge turn-local context compaction cleanly into the turn's process block.
      movedNarrationIds.add(message.id);
      sideBlockEntries.push(message);
    }
  }

  return {
    firstProcessIndex: firstBlockItemIndex !== -1 ? Math.min(firstBlockItemIndex, firstProcessIndex) : firstProcessIndex,
    lastProcessIndex,
    hasTrailingAssistantText,
    sideBlockEntries,
    sideEntries,
    movedNarrationIds,
  };
}
