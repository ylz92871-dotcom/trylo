import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from 'react';
import { EventReasoningNote } from './EventReasoningNote';
import { FileChangeCards } from './FileChangeCard';
import { ToolCard } from './ToolCard';
import { ViewedImageStrip } from './ViewedImagePreview';
import { isViewImageTool } from '../../tooling/use-workspace-image-url';
import { computeFileChanges } from './file-change';
import { coalesceToolReplays } from './coalesce-tool-replays';
import { partitionSideModeTurn, type ReasoningEntry } from './reasoning-turn-projection';
import { toolEventTargetLabel, toolEventVerb } from './tool-event-presentation';
import { isSubagentSpawnCall, suppressesOrchestrationReceipt } from './orchestration-tools';
import type { ChatMessage, SubagentMessage, TextMessage, ThinkingMessage, ToolMessage } from './types';

export type { ReasoningEntry };

export interface ReasoningTurn {
  readonly turnId: string;
  readonly title: string;
  readonly entries: readonly ReasoningEntry[];
  readonly active: boolean;
}

export interface ReasoningStep {
  readonly id: string;
  readonly title: string;
  readonly narrations: readonly TextMessage[];
  readonly thoughts: readonly ThinkingMessage[];
  readonly tools: readonly ToolMessage[];
  readonly status: 'running' | 'error' | 'interrupted' | 'done';
  readonly active: boolean;
  readonly durationMs?: number;
}

const COMPACT_THOUGHT_CHAR_LIMIT = 140;
const COMPACT_THOUGHT_LINE_LIMIT = 3;

function compactText(text: string, maxLen: number): string {
  const line = text.trim().replace(/\s+/g, ' ');
  if (!line) return '';
  return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line;
}

function compactTurnTitle(text: string): string {
  return compactText(text, 48) || '当前轮次';
}

function formatDuration(durationMs?: number): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) return '';
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const seconds = durationMs / 1000;
  return seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds)}s`;
}

function singleToolStepTitle(tool: ToolMessage): string {
  if (isSubagentSpawnCall(tool)) {
    const task = tool.input?.['taskName'] ?? tool.input?.['description'];
    return typeof task === 'string' && task.trim() ? `委派 ${compactText(task, 32)}` : '委派子智能体';
  }
  const description = tool.input?.['description'];
  if (typeof description === 'string' && description.trim() && !/^\s*(?:\{|\[)/.test(description)) {
    return compactText(description, 32);
  }
  const name = tool.tool.split('__').at(-1)?.toLowerCase() ?? '';
  if (name === 'wait') return '等待响应';
  if (name === 'snapshot' || name === 'screenshot') return '查看画面';
  if (name === 'bash' || name === 'shell' || name === 'exec' || name === 'execute' || name === 'run_command') {
    return '执行命令';
  }
  const verb = toolEventVerb(tool.tool);
  const rawTarget = tool.input?.['file_path'] ?? tool.input?.['path'] ?? tool.input?.['url'];
  if (typeof rawTarget === 'string' && rawTarget.trim()) {
    const clean = rawTarget.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) ?? rawTarget;
    return `${verb} ${compactText(clean, 26)}`;
  }
  if (/^(read|read_file|view_file|view_image|edit|write|multiedit|notebookedit|notebook_edit)$/.test(name) && tool.summary.trim() && !/^\s*(?:\{|\[)/.test(tool.summary)) {
    const clean = tool.summary.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) ?? tool.summary;
    return `${verb} ${compactText(clean, 26)}`;
  }
  return verb;
}

function compactToolTarget(tool: ToolMessage): string {
  if (isSubagentSpawnCall(tool)) {
    const task = tool.input?.['taskName'];
    return typeof task === 'string' ? compactText(task, 44) : '';
  }
  const target = toolEventTargetLabel(tool);
  if (!target) return '';
  const name = tool.tool.split('__').at(-1)?.toLowerCase() ?? '';
  if (/^(read|read_file|view_file|view_image|edit|edit_file|write|write_file|multiedit|notebookedit|notebook_edit)$/.test(name)) {
    const clean = target.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) ?? target;
    return compactText(clean, 44);
  }
  return compactText(target, 56);
}

function deriveStepTitle(
  tools: readonly ToolMessage[],
  active: boolean,
  stepIndex: number,
  totalSteps: number,
): string {
  if (tools.length === 1 && tools[0]) return singleToolStepTitle(tools[0]);
  if (tools.length > 1) {
    const verbs = new Set(tools.map((tool) => toolEventVerb(tool.tool)));
    if (verbs.size === 1) {
      const onlyVerb = [...verbs][0] ?? '操作';
      if (onlyVerb === '委派') return `委派 ${tools.length} 个子任务`;
      return `${onlyVerb} ${tools.length} 项`;
    }
    return `${singleToolStepTitle(tools[0]!)} 等 ${tools.length} 项`;
  }
  if (active) return '正在思考';
  if (stepIndex === totalSteps - 1 && totalSteps > 1) return '整理结论';
  return '思考分析';
}

function isLongThoughtGroup(thoughts: readonly ThinkingMessage[]): boolean {
  let chars = 0;
  let lines = 0;
  for (const thought of thoughts) {
    const text = thought.preview.trim() || thought.summary.trim();
    if (!text) continue;
    chars += text.length;
    lines += text.split(/\r?\n/).length;
  }
  return chars > COMPACT_THOUGHT_CHAR_LIMIT || lines > COMPACT_THOUGHT_LINE_LIMIT;
}

/** Group chronological thinking, intermediate narration, and tool entries into clean timeline steps. */
export function groupEntriesIntoSteps(
  entries: readonly ReasoningEntry[],
  turnActive: boolean,
): readonly ReasoningStep[] {
  type Bucket = {
    id: string;
    narrations: TextMessage[];
    thoughts: ThinkingMessage[];
    tools: ToolMessage[];
  };
  const buckets: Bucket[] = [];
  let current: Bucket | null = null;

  for (const entry of entries) {
    if (entry.kind === 'thinking') {
      const hasText = Boolean(entry.preview.trim() || entry.summary.trim());
      if (!hasText) continue;
      if (!current || current.tools.length > 0) {
        current = { id: entry.id, narrations: [], thoughts: [], tools: [] };
        buckets.push(current);
      }
      current.thoughts.push(entry);
      continue;
    }

    if (entry.kind === 'text') {
      if (!entry.text.trim()) continue;
      if (!current || current.tools.length > 0) {
        current = { id: entry.id, narrations: [], thoughts: [], tools: [] };
        buckets.push(current);
      }
      current.narrations.push(entry);
      continue;
    }

    const settledTool =
      !turnActive && (entry.status === 'running' || entry.status === 'pending')
        ? { ...entry, status: 'interrupted' as const }
        : entry;
    // A delegation is its own step. Keeping it out of a neighbouring tool
    // batch is what makes "委派 <任务>" readable instead of another "N 项".
    if (isSubagentSpawnCall(settledTool)) current = null;
    if (!current) {
      current = { id: settledTool.id, narrations: [], thoughts: [], tools: [] };
      buckets.push(current);
    }
    current.tools.push(settledTool);
    if (isSubagentSpawnCall(settledTool)) current = null;
  }

  return buckets.map((bucket, index) => {
    const isLast = index === buckets.length - 1;
    const hasRunningTool = bucket.tools.some(
      (tool) => tool.status === 'running' || tool.status === 'pending',
    );
    // While the turn itself is live, keep the tail step continuously active
    // even across brief gaps between tool completion and the next model delta.
    const active = turnActive && (hasRunningTool || isLast);
    const status: ReasoningStep['status'] = active
      ? 'running'
      : bucket.tools.some((tool) => tool.status === 'error')
        ? 'error'
        : bucket.tools.some((tool) => tool.status === 'interrupted')
          ? 'interrupted'
          : 'done';
    const totalDuration = bucket.tools.reduce(
      (sum, tool) => (typeof tool.durationMs === 'number' && tool.durationMs > 0 ? sum + tool.durationMs : sum),
      0,
    );
    return {
      id: bucket.id,
      title: deriveStepTitle(bucket.tools, active, index, buckets.length),
      narrations: bucket.narrations,
      thoughts: bucket.thoughts,
      tools: bucket.tools,
      status,
      active,
      durationMs: totalDuration > 0 ? totalDuration : undefined,
    };
  });
}

/** Group process entries (thinking, intermediate narration, tools) by turn from canonical messages. */
export function extractReasoningTurns(
  messages: readonly ChatMessage[],
  running: boolean,
): readonly ReasoningTurn[] {
  const rawTurns: { turnId: string; title: string; msgs: ChatMessage[] }[] = [];
  let current: { turnId: string; title: string; msgs: ChatMessage[] } | null = null;

  for (const message of messages) {
    if (message.kind === 'notice' && !message.text.trim()) continue;
    if (message.kind === 'text' && message.role === 'user' && !message.steerState) {
      if (current) rawTurns.push(current);
      current = { turnId: message.id, title: compactTurnTitle(message.text), msgs: [message] };
      continue;
    }
    if (!current) {
      if (message.kind !== 'thinking' && message.kind !== 'tool') continue;
      current = {
        turnId: message.turnId ?? message.id,
        title: '思考过程',
        msgs: [message],
      };
      continue;
    }
    current.msgs.push(message);
  }
  if (current) rawTurns.push(current);

  const lastTurnId = rawTurns.at(-1)?.turnId;
  const turns: ReasoningTurn[] = [];
  for (const turn of rawTurns) {
    const allTurnMsgs = coalesceToolReplays(turn.msgs);
    const agents = allTurnMsgs.filter((message): message is SubagentMessage => message.kind === 'subagent');
    const turnMsgs =
      agents.length === 0
        ? allTurnMsgs
        : allTurnMsgs.filter((message) => message.kind !== 'tool' || !suppressesOrchestrationReceipt(message));
    const turnActive = running && turn.turnId === lastTurnId;
    const partition = partitionSideModeTurn(turnMsgs, turnActive);
    if (partition.sideEntries.length === 0) continue;

    turns.push({
      turnId: turn.turnId,
      title: turn.title,
      entries: partition.sideEntries,
      // Keep the live turn continuously active until `running` ends (no flicker between steps).
      active: turnActive,
    });
  }

  return turns;
}

/** Flat, icon-free typographic tool receipt; expands full ToolCard/FileChangeCards on demand. */
function SideToolRow({
  tool,
  workspacePath,
  onOpenArtifact,
  open,
  focused,
  onToggle,
}: {
  readonly tool: ToolMessage;
  readonly workspacePath?: string;
  readonly onOpenArtifact?: (path: string) => void;
  readonly open: boolean;
  readonly focused: boolean;
  readonly onToggle: () => void;
}): ReactElement {
  const verb = toolEventVerb(tool.tool);
  const target = compactToolTarget(tool);
  const isRunning = tool.status === 'running' || tool.status === 'pending';
  const isError = tool.status === 'error';
  const isInterrupted = tool.status === 'interrupted';
  const meta = isRunning
    ? '执行中'
    : isError
      ? '失败'
      : isInterrupted
        ? '已中断'
        : formatDuration(tool.durationMs);

  return (
    <div
      data-tool-id={tool.id}
      className={`reasoning-tool-row${isError ? ' reasoning-tool-row--error' : ''}${isRunning ? ' reasoning-tool-row--running' : ''}${focused ? ' reasoning-tool-row--focused' : ''}`}
    >
      <button
        type="button"
        className="reasoning-tool-row__summary"
        aria-expanded={open}
        onClick={onToggle}
      >
        <span className="reasoning-tool-row__verb">{verb}</span>
        {target && <span className="reasoning-tool-row__target">{target}</span>}
        {meta && <span className="reasoning-tool-row__meta">{meta}</span>}
      </button>
      {open && (
        <div className="reasoning-tool-row__detail">
          {computeFileChanges(tool.tool, tool.input, tool.outputContent).length > 0 ? (
            <FileChangeCards
              variant="event"
              message={tool}
              workspacePath={workspacePath}
              onOpenFile={onOpenArtifact}
            />
          ) : (
            <ToolCard
              variant="event"
              message={tool}
              workspacePath={workspacePath}
              onOpenArtifact={onOpenArtifact}
              defaultExpanded
              hideViewedImages
            />
          )}
        </div>
      )}
    </div>
  );
}

export interface ReasoningSidePanelProps {
  readonly turns: readonly ReasoningTurn[];
  readonly selectedTurnId: string | null;
  readonly focusedToolId?: string | null;
  readonly focusedThoughtId?: string | null;
  readonly focusSeq?: number;
  readonly width: number;
  readonly workspacePath?: string;
  readonly onOpenArtifact?: (path: string) => void;
  readonly onSelectTurn: (turnId: string | null) => void;
  readonly onSwitchInline: () => void;
  readonly onClose: () => void;
}

/** Pure editorial right-hand inspector for live & settled reasoning and tool steps. */
export function ReasoningSidePanel({
  turns,
  selectedTurnId,
  focusedToolId = null,
  focusedThoughtId = null,
  focusSeq = 0,
  width,
  workspacePath,
  onOpenArtifact,
  onSelectTurn,
  onSwitchInline,
  onClose,
}: ReasoningSidePanelProps): ReactElement | null {
  const bodyRef = useRef<HTMLDivElement>(null);
  const [followTail, setFollowTail] = useState(true);
  const [showFullRaw, setShowFullRaw] = useState(false);
  const [expandedSteps, setExpandedSteps] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedTools, setExpandedTools] = useState<ReadonlySet<string>>(() => new Set());
  const [highlightedToolId, setHighlightedToolId] = useState<string | null>(null);
  const [highlightedThoughtId, setHighlightedThoughtId] = useState<string | null>(null);

  const selectedIndex =
    selectedTurnId !== null ? turns.findIndex((turn) => turn.turnId === selectedTurnId) : -1;
  const activeIndex = selectedIndex >= 0 ? selectedIndex : turns.length - 1;
  const currentTurn = turns[activeIndex];
  const currentTurnId = currentTurn?.turnId ?? '';
  const currentTurnActive = currentTurn?.active ?? false;
  const currentEntries = currentTurn?.entries;

  const steps = useMemo(
    () => (currentEntries ? groupEntriesIntoSteps(currentEntries, currentTurnActive) : []),
    [currentEntries, currentTurnActive],
  );

  // Track streaming content growth so auto-follow keeps up on every live delta.
  const liveSignature = useMemo(() => {
    if (!currentEntries || currentEntries.length === 0) return '0';
    const tail = currentEntries.at(-1);
    const tailLen =
      tail?.kind === 'thinking'
        ? tail.preview.length
        : tail?.kind === 'text'
          ? tail.text.length
          : tail?.outputText?.length ?? 0;
    return `${currentEntries.length}:${tail?.id ?? ''}:${tailLen}:${tail?.kind === 'tool' ? tail.status : ''}`;
  }, [currentEntries]);

  useEffect(() => {
    setFollowTail(true);
    setExpandedSteps(new Set());
    setExpandedTools(new Set());
    setHighlightedToolId(null);
    setHighlightedThoughtId(null);
  }, [currentTurnId]);

  useEffect(() => {
    if (focusSeq === 0 || (!focusedToolId && !focusedThoughtId)) return;
    setFollowTail(false);

    if (focusedToolId) {
      setHighlightedToolId(focusedToolId);
      setHighlightedThoughtId(null);
      setExpandedTools((prev) => {
        if (prev.has(focusedToolId)) return prev;
        const next = new Set(prev);
        next.add(focusedToolId);
        return next;
      });
    } else if (focusedThoughtId) {
      setHighlightedToolId(null);
      setHighlightedThoughtId(focusedThoughtId);
      const ownerStep = steps.find((step) =>
        step.thoughts.some((thought) => thought.id === focusedThoughtId),
      );
      if (ownerStep) {
        setExpandedSteps((prev) => {
          if (prev.has(ownerStep.id)) return prev;
          const next = new Set(prev);
          next.add(ownerStep.id);
          return next;
        });
      }
    }

    const scrollTarget = (): void => {
      const container = bodyRef.current;
      if (!container) return;
      if (focusedToolId) {
        const row = Array.from(container.querySelectorAll<HTMLElement>('[data-tool-id]')).find(
          (el) => el.dataset.toolId === focusedToolId,
        );
        row?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
      } else if (focusedThoughtId) {
        const note = Array.from(container.querySelectorAll<HTMLElement>('[data-thought-id]')).find(
          (el) => el.dataset.thoughtId === focusedThoughtId,
        );
        note?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
      }
    };

    scrollTarget();
    const raf =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(scrollTarget) : 0;
    return () => {
      if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
    };
  }, [focusedToolId, focusedThoughtId, focusSeq, steps]);

  useEffect(() => {
    if (!followTail || !currentTurnActive) return;
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [followTail, currentTurnActive, liveSignature]);

  if (turns.length === 0 || !currentTurn) return null;

  const prevTurn = activeIndex > 0 ? turns[activeIndex - 1] : undefined;
  const nextTurn = activeIndex < turns.length - 1 ? turns[activeIndex + 1] : undefined;

  const toggleStepThought = (stepId: string): void => {
    setExpandedSteps((prev) => {
      const next = new Set(prev);
      if (next.has(stepId)) next.delete(stepId);
      else next.add(stepId);
      return next;
    });
  };

  const toggleToolRow = (toolId: string): void => {
    setExpandedTools((prev) => {
      const next = new Set(prev);
      if (next.has(toolId)) next.delete(toolId);
      else next.add(toolId);
      return next;
    });
  };

  const handleScroll = (): void => {
    const el = bodyRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    setFollowTail(distance <= 40);
  };

  return (
    <aside
      className="reasoning-side-panel"
      style={{ '--reasoning-side-w': `${width}px` } as CSSProperties}
      aria-label="思考过程侧栏"
    >
      <header className="reasoning-side-panel__header">
        <div className="reasoning-side-panel__title">
          <strong className={currentTurn.active ? 'reasoning-side-panel__heading--live' : undefined}>
            {currentTurn.active ? '正在思考' : '思考过程'}
          </strong>
          <span className="reasoning-side-panel__count">{steps.length} 步</span>
        </div>
        <div className="reasoning-side-panel__actions">
          <div className="reasoning-side-panel__density" role="group" aria-label="思考展示密度">
            <button
              type="button"
              className={`reasoning-side-panel__text-btn${!showFullRaw ? ' is-active' : ''}`}
              aria-pressed={!showFullRaw}
              onClick={() => setShowFullRaw(false)}
            >
              精简
            </button>
            <button
              type="button"
              className={`reasoning-side-panel__text-btn${showFullRaw ? ' is-active' : ''}`}
              aria-pressed={showFullRaw}
              onClick={() => setShowFullRaw(true)}
            >
              原文
            </button>
          </div>
          {turns.length > 1 && (
            <div className="reasoning-side-panel__pager-group">
              <button
                type="button"
                className="reasoning-side-panel__text-btn"
                aria-label="上一轮思考"
                title="上一轮思考"
                disabled={!prevTurn}
                onClick={() => prevTurn && onSelectTurn(prevTurn.turnId)}
              >
                ‹
              </button>
              <span className="reasoning-side-panel__pager">
                {activeIndex + 1}/{turns.length}
              </span>
              <button
                type="button"
                className="reasoning-side-panel__text-btn"
                aria-label="下一轮思考"
                title="下一轮思考"
                disabled={!nextTurn}
                onClick={() => {
                  if (!nextTurn) return;
                  onSelectTurn(activeIndex + 1 === turns.length - 1 ? null : nextTurn.turnId);
                }}
              >
                ›
              </button>
            </div>
          )}
          <span className="reasoning-side-panel__sep" aria-hidden="true" />
          <button
            type="button"
            className="reasoning-side-panel__text-btn"
            aria-label="切回对话内联展示"
            title="切回对话内联展示"
            onClick={onSwitchInline}
          >
            内联
          </button>
          <button
            type="button"
            className="reasoning-side-panel__text-btn reasoning-side-panel__close"
            aria-label="收起思考栏"
            title="收起思考栏"
            onClick={onClose}
          >
            ×
          </button>
        </div>
      </header>

      <div
        ref={bodyRef}
        className="reasoning-side-panel__body"
        onScroll={handleScroll}
        tabIndex={0}
        aria-label="原始思考流内容"
      >
        <p className="reasoning-side-panel__turn-quote" title={currentTurn.title}>
          {currentTurn.title}
        </p>

        <ol className="reasoning-timeline" aria-label="思考与执行步骤">
          {steps.map((step) => {
            const hasNarration = step.narrations.length > 0;
            const hasThoughts = step.thoughts.length > 0;
            const isLong = isLongThoughtGroup(step.thoughts);
            const isExpanded = expandedSteps.has(step.id);
            const hideBehindToggle =
              !showFullRaw && !step.active && hasNarration && !isExpanded;
            const isClamped =
              !showFullRaw && !step.active && !hasNarration && !isExpanded && isLong;
            const showToggle =
              !showFullRaw && !step.active && hasThoughts && (hasNarration || isLong);

            const metaText = step.active
              ? step.tools.some((t) => t.status === 'running' || t.status === 'pending')
                ? '执行中'
                : '进行中'
              : step.status === 'error'
                ? '异常'
                : step.status === 'interrupted'
                  ? '已中断'
                  : formatDuration(step.durationMs);

            return (
              <li
                key={step.id}
                className={`reasoning-step reasoning-step--${step.status}${step.active ? ' reasoning-step--active' : ''}`}
              >
                <div className="reasoning-step__head">
                  <span className={`reasoning-step__title${step.active ? ' reasoning-step__title--live' : ''}`}>
                    {step.title}
                  </span>
                  {metaText && <span className="reasoning-step__meta">{metaText}</span>}
                </div>

                {hasNarration && (
                  <div className="reasoning-step__narrations">
                    {step.narrations.map((narration) => (
                      <p key={narration.id} className="reasoning-step__narration">
                        {narration.text.trim()}
                      </p>
                    ))}
                  </div>
                )}

                {step.tools.length > 0 && (() => {
                  const viewedImages = step.tools.filter(isViewImageTool);
                  return (
                    <div className="reasoning-step__tools">
                      {step.tools.map((tool) => (
                        <SideToolRow
                          key={tool.id}
                          tool={tool}
                          workspacePath={workspacePath}
                          onOpenArtifact={onOpenArtifact}
                          open={expandedTools.has(tool.id)}
                          focused={highlightedToolId === tool.id}
                          onToggle={() => toggleToolRow(tool.id)}
                        />
                      ))}
                      {viewedImages.length > 0 && (
                        <ViewedImageStrip
                          tools={viewedImages}
                          workspacePath={workspacePath}
                          compact
                          onOpenArtifact={onOpenArtifact}
                        />
                      )}
                    </div>
                  );
                })()}

                {hasThoughts && (
                  <div className="reasoning-step__thought-block">
                    {!hideBehindToggle && (
                      <div
                        className={`reasoning-step__thoughts${isClamped ? ' reasoning-step__thoughts--clamped' : ''}`}
                      >
                        {step.thoughts.map((thought) => (
                          <div
                            key={thought.id}
                            data-thought-id={thought.id}
                            className={`reasoning-step__note${highlightedThoughtId === thought.id ? ' reasoning-step__note--focused' : ''}`}
                          >
                            <EventReasoningNote message={thought} />
                          </div>
                        ))}
                      </div>
                    )}
                    {showToggle && (
                      <button
                        type="button"
                        className="reasoning-step__toggle"
                        onClick={() => toggleStepThought(step.id)}
                      >
                        {isExpanded ? '收起思考' : hasNarration ? '查看思考' : '展开思考'}
                      </button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ol>

        {currentTurn.active && !followTail && (
          <button
            type="button"
            className="reasoning-side-panel__follow"
            onClick={() => {
              setFollowTail(true);
              const el = bodyRef.current;
              if (el) el.scrollTop = el.scrollHeight;
            }}
          >
            回到底部
          </button>
        )}
      </div>
    </aside>
  );
}
