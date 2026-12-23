import { memo, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { Loader } from 'lucide-react';
import { compactionNoticePresentation } from './CompactionCard';
import { ViewedImageStrip } from './ViewedImagePreview';
import { isViewImageTool } from '../../tooling/use-workspace-image-url';
import { toolEventTargetLabel, toolEventVerb } from './tool-event-presentation';
import { isSubagentSpawnCall } from './orchestration-tools';
import { useStreamedText } from './use-streamed-text';
import { targetResultFactsOf, type TargetResultFacts } from '../../tooling/classifiers/windows-mcp-classifier';
import type { SideBlockEntry } from './reasoning-turn-projection';
import type { CompactionMessage, NoticeMessage, ThinkingMessage, ToolMessage } from './types';

export type SideProcessEntry = SideBlockEntry;

export interface InspectReasoningTarget {
  readonly toolId?: string;
  readonly thoughtId?: string;
  readonly stepId?: string;
}

export interface SideTurnProcessBlockProps {
  readonly entries: readonly SideProcessEntry[];
  readonly active: boolean;
  readonly turnId: string;
  readonly elapsedMs?: number;
  readonly workspacePath?: string;
  readonly onOpenArtifact?: (path: string) => void;
  readonly turnRecovered?: boolean;
  readonly inspected?: boolean;
  readonly onInspectInSidePanel?: (turnId: string, target?: InspectReasoningTarget) => void;
}

function compactText(text: string, limit: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, limit - 1)}…`;
}

function formatDuration(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  return seconds >= 10 ? `${Math.round(seconds)}s` : `${seconds.toFixed(1)}s`;
}

function formatTurnElapsed(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
  const totalSec = Math.max(1, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}秒`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return sec === 0 ? `${min}分` : `${min}分${sec}秒`;
}

function formatTokens(tokens: number | undefined): string {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return '';
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);
}

const TAKEOVER_BADGE_LABELS: Readonly<Record<string, string>> = {
  safe_release: '用户接管 · 已安全释放',
  yielded: '控制权已交还用户',
  cancelled: '用户接管 · 操作已取消',
  verifying: '用户接管 · 只读验证后暂停',
};

function takeoverBadgeLabel(entries: readonly SideProcessEntry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.kind !== 'tool' || !entry.tool.startsWith('mcp__trylo-windows__')) continue;
    const fact: TargetResultFacts | null = targetResultFactsOf(
      entry.outputContent ??
        (entry.outputText !== undefined ? [{ type: 'text', text: entry.outputText }] : undefined),
    );
    if (fact?.takeover) return TAKEOVER_BADGE_LABELS[fact.takeover] ?? fact.takeover;
  }
  return null;
}

function toolTargetText(tool: ToolMessage): string {
  const input = tool.input;
  const raw = isSubagentSpawnCall(tool)
    ? input?.['taskName'] ?? input?.['prompt']
    : input?.['command'] ??
      input?.['file_path'] ??
      input?.['path'] ??
      input?.['pattern'] ??
      input?.['query'] ??
      input?.['url'] ??
      input?.['prompt'];
  const fallback = toolEventTargetLabel(tool);
  const candidate = typeof raw === 'string' && raw.trim() ? raw.trim() : fallback;
  if (!candidate || candidate === '{}') return '';
  const name = tool.tool.toLowerCase();
  if (/^(read|read_file|view_file|view_image|edit|edit_file|write|write_file|multiedit|notebookedit|notebook_edit)$/.test(name)) {
    const clean = candidate.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) ?? candidate;
    return compactText(clean, 48);
  }
  return compactText(candidate, 68);
}

function liveStageTitle(runningTool: ToolMessage | undefined): string {
  if (!runningTool) return '正在思考';
  const verb = toolEventVerb(runningTool.tool);
  const input = runningTool.input;
  const rawTarget =
    input?.['file_path'] ??
    input?.['path'] ??
    input?.['command'] ??
    input?.['query'] ??
    input?.['url'];
  const fileLabel = typeof rawTarget === 'string' && rawTarget.trim()
    ? compactText(rawTarget.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) ?? rawTarget, 28)
    : '';
  return fileLabel ? `正在${verb} · ${fileLabel}` : `正在${verb}`;
}

function isBoilerplateThought(text: string): boolean {
  const clean = text.trim();
  if (!clean) return true;
  if (/^(continue|ok|okay|alright|done|yes|no|hmm)\b[:.!?\s]*$/i.test(clean)) return true;
  if (/^(?:the user says|continue:\s*run|let's check|now let's)\b/i.test(clean) && clean.length < 48) {
    return true;
  }
  return false;
}

function normalizeForDedupe(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

type ExecTimelineItem =
  | { readonly kind: 'thinking'; readonly id: string; readonly thought: ThinkingMessage }
  | { readonly kind: 'tool'; readonly id: string; readonly tool: ToolMessage };

/** Deduplicate replayed tools & consecutive identical reads while preserving exact chronological order with thoughts. */
function dedupeExecutionItems(items: readonly ExecTimelineItem[]): readonly ExecTimelineItem[] {
  const seenToolIds = new Set<string>();
  const seenThoughtIds = new Set<string>();
  const deduped: ExecTimelineItem[] = [];

  for (const item of items) {
    if (item.kind === 'thinking') {
      if (seenThoughtIds.has(item.thought.id)) continue;
      seenThoughtIds.add(item.thought.id);
      deduped.push(item);
      continue;
    }

    const tool = item.tool;
    const identity = tool.toolCallId ? `${tool.tool}\0${tool.toolCallId}` : tool.id;
    if (seenToolIds.has(identity)) continue;
    seenToolIds.add(identity);

    const prevIndex = deduped.length - 1;
    const prev = prevIndex >= 0 ? deduped[prevIndex] : undefined;
    if (prev?.kind === 'tool') {
      const signature = `${tool.tool.toLowerCase()}\0${toolTargetText(tool)}\0${tool.status}`;
      const prevSignature = `${prev.tool.tool.toLowerCase()}\0${toolTargetText(prev.tool)}\0${prev.tool.status}`;
      if (
        signature === prevSignature &&
        /^(read|read_file|view_file|view_image)$/i.test(tool.tool)
      ) {
        deduped[prevIndex] = item;
        continue;
      }
    }
    deduped.push(item);
  }
  return deduped;
}

type SideBodyRow =
  | { readonly kind: 'summary'; readonly id: string; readonly text: string }
  | {
      readonly kind: 'exec_block';
      readonly id: string;
      readonly items: readonly ExecTimelineItem[];
    }
  | { readonly kind: 'compaction'; readonly id: string; readonly message: CompactionMessage | NoticeMessage };

/**
 * Project settled entries into alternating milestone summaries and chronological execution blocks.
 * Thinking passages remain in exact chronological order alongside operations inside each block.
 */
function buildSideBodyRows(entries: readonly SideProcessEntry[]): readonly SideBodyRow[] {
  // The main block is a bounded view; the right panel retains every narration.
  const narrations = entries.filter((entry) => entry.kind === 'text' && entry.text.trim());
  const milestoneIds = new Set([narrations[0]?.id, narrations.at(-1)?.id]);
  const rows: SideBodyRow[] = [];
  let pendingItems: ExecTimelineItem[] = [];
  let hasPendingTools = false;
  let lastSummaryKey = '';

  const flushExecBlock = (forceFlush = false): void => {
    const items = dedupeExecutionItems(pendingItems);
    const hasTools = items.some((item) => item.kind === 'tool');
    // Keep pre-opening thoughts paired with the first post-summary execution block
    // rather than spawning an orphan block above the opening milestone summary.
    if (!hasTools && (rows.length === 0 || !forceFlush)) {
      return;
    }
    pendingItems = [];
    hasPendingTools = false;
    if (items.length === 0) return;
    rows.push({
      kind: 'exec_block',
      id: `exec:${items[0]!.id}`,
      items,
    });
  };

  for (const entry of entries) {
    if (entry.kind === 'compaction' || entry.kind === 'notice') {
      flushExecBlock(true);
      if (
        entry.kind === 'notice' &&
        entries.some((other) => other.kind === 'compaction')
      ) {
        continue;
      }
      rows.push({ kind: 'compaction', id: entry.id, message: entry });
      continue;
    }

    if (entry.kind === 'tool') {
      pendingItems.push({ kind: 'tool', id: entry.id, tool: entry });
      hasPendingTools = true;
      continue;
    }

    if (entry.kind === 'thinking') {
      const candidate = entry.preview.trim() || entry.summary.trim();
      if (!isBoilerplateThought(candidate)) {
        pendingItems.push({ kind: 'thinking', id: `th:${entry.id}`, thought: entry });
      }
      continue;
    }

    const text = entry.text.trim();
    if (!text || !milestoneIds.has(entry.id)) continue;
    const dedupeKey = normalizeForDedupe(text);
    if (dedupeKey === lastSummaryKey) {
      continue;
    }
    if (hasPendingTools) {
      flushExecBlock();
    } else {
      flushExecBlock();
    }
    lastSummaryKey = dedupeKey;
    rows.push({
      kind: 'summary',
      id: entry.id,
      text,
    });
  }

  // Fallback when a turn had no readable assistant narrations: promote low-frequency
  // substantive thinking summaries interleaved with chronological execution blocks.
  if (!rows.some((row) => row.kind === 'summary') && hasPendingTools) {
    const thoughts = entries.filter((entry) => entry.kind === 'thinking'
      && !isBoilerplateThought(entry.summary.trim() || entry.preview.trim()));
    const thoughtMilestoneIds = new Set([thoughts[0]?.id, thoughts.at(-1)?.id]);
    const promoted: SideBodyRow[] = [];
    let batchItems: ExecTimelineItem[] = [];
    let pendingSummary: ThinkingMessage | undefined;
    let lastFallbackKey = '';

    const pushBatch = (): void => {
      const items = dedupeExecutionItems(batchItems);
      batchItems = [];
      if (items.length === 0) return;
      promoted.push({ kind: 'exec_block', id: `exec:${items[0]!.id}`, items });
    };

    for (const entry of entries) {
      if (entry.kind === 'compaction' || entry.kind === 'notice') {
        pushBatch();
        promoted.push({ kind: 'compaction', id: entry.id, message: entry });
        continue;
      }
      if (entry.kind === 'thinking') {
        const candidate = entry.summary.trim() || entry.preview.trim();
        if (!isBoilerplateThought(candidate)) {
          pendingSummary = entry;
          batchItems.push({ kind: 'thinking', id: `th:${entry.id}`, thought: entry });
        }
        continue;
      }
      if (entry.kind === 'tool') {
        if (pendingSummary && thoughtMilestoneIds.has(pendingSummary.id)) {
          const text = compactText(pendingSummary.summary.trim() || pendingSummary.preview.trim(), 140);
          const key = normalizeForDedupe(text);
          if (key && key !== lastFallbackKey) {
            batchItems = batchItems.filter((item) => item.id !== `th:${pendingSummary!.id}`);
            pushBatch();
            lastFallbackKey = key;
            promoted.push({ kind: 'summary', id: pendingSummary.id, text });
          }
          pendingSummary = undefined;
        }
        batchItems.push({ kind: 'tool', id: entry.id, tool: entry });
      }
    }
    pushBatch();
    return promoted;
  }

  flushExecBlock(true);
  return rows;
}

function SideImageGroupRow({
  tools,
  turnId,
  turnRecovered,
  workspacePath,
  onOpenArtifact,
  onInspectInSidePanel,
}: {
  readonly tools: readonly ToolMessage[];
  readonly turnId: string;
  readonly turnRecovered: boolean;
  readonly workspacePath?: string;
  readonly onOpenArtifact?: (path: string) => void;
  readonly onInspectInSidePanel?: (turnId: string, target?: InspectReasoningTarget) => void;
}): ReactElement {
  const [previewOpen, setPreviewOpen] = useState(true);
  const label = tools.length === 1 && tools[0]
    ? `查看图片 ${toolTargetText(tools[0])}`.trim()
    : `查看了 ${tools.length} 张图片`;
  const totalMs = tools.reduce(
    (sum, tool) => (typeof tool.durationMs === 'number' && tool.durationMs > 0 ? sum + tool.durationMs : sum),
    0,
  );
  const duration = formatDuration(totalMs);
  const hasError = !turnRecovered && tools.some((tool) => tool.status === 'error');
  const firstToolId = tools[0]?.id;

  return (
    <div className={`side-process__image-group${hasError ? ' is-error' : ''}`}>
      <div className="side-process__image-head">
        <button
          type="button"
          className="side-process__image-toggle"
          aria-expanded={previewOpen}
          onClick={() => setPreviewOpen((prev) => !prev)}
        >
          <span className="side-process__tool-verb">{label}</span>
          {duration && <span className="side-process__tool-meta">{duration}</span>}
          <span className={`side-process__exec-chevron${previewOpen ? ' is-open' : ''}`} aria-hidden="true">
            ›
          </span>
        </button>
        {onInspectInSidePanel && firstToolId && (
          <button
            type="button"
            className="side-process__jump-btn"
            aria-label="在右侧栏定位查看图片详情"
            title="在右侧栏查看详情"
            onClick={() => onInspectInSidePanel(turnId, { toolId: firstToolId })}
          >
            详情 ›
          </button>
        )}
      </div>
      {previewOpen && (
        <ViewedImageStrip
          tools={tools}
          workspacePath={workspacePath}
          compact
          onOpenArtifact={onOpenArtifact}
          onInspectTool={onInspectInSidePanel ? (toolId) => onInspectInSidePanel(turnId, { toolId }) : undefined}
        />
      )}
    </div>
  );
}

function executionSummaryLabel(tools: readonly ToolMessage[], thoughts: readonly ThinkingMessage[]): string {
  if (tools.length === 1 && tools[0]) {
    const only = tools[0];
    const verb = toolEventVerb(only.tool);
    const target = toolTargetText(only);
    return target ? `已${verb} ${target}` : `已${verb}`;
  }
  if (tools.length > 1) {
    const verbs: string[] = [];
    const seen = new Set<string>();
    for (const tool of tools) {
      const verb = toolEventVerb(tool.tool);
      if (!seen.has(verb)) {
        seen.add(verb);
        verbs.push(verb);
      }
    }
    if (verbs.length === 1) {
      const onlyVerb = verbs[0]!;
      if (onlyVerb === '执行') return `运行了 ${tools.length} 次命令`;
      if (onlyVerb === '查看图片') return `查看了 ${tools.length} 张图片`;
      if (onlyVerb === '委派') return `委派了 ${tools.length} 个子任务`;
      return `已${onlyVerb} ${tools.length} 项`;
    }
    const phrase = (verb: string, first: boolean): string => {
      if (verb === '执行') return first ? '已运行命令' : '运行了命令';
      if (verb === '查看图片') return first ? '已查看图片' : '查看了图片';
      if (verb === '委派') return first ? '已委派子智能体' : '委派了子智能体';
      return first ? `已${verb}文件` : `${verb}了文件`;
    };
    const firstPhrase = phrase(verbs[0]!, true);
    const secondPhrase = phrase(verbs[1]!, false);
    if (verbs.length === 2) return `${firstPhrase}并${secondPhrase}`;
    return `${firstPhrase}、${secondPhrase}等 ${tools.length} 项操作`;
  }
  return thoughts.length > 1 ? `思考记录 · ${thoughts.length} 段` : '思考记录';
}

function SideSummaryLine({
  turnId,
  summaryId,
  text,
  streaming,
}: {
  readonly turnId: string;
  readonly summaryId: string;
  readonly text: string;
  readonly streaming: boolean;
}): ReactElement {
  const revealed = useStreamedText(`${turnId}:summary:${summaryId}`, text, streaming);
  return <p className="side-process__summary-text">{revealed}</p>;
}

type ExecRenderNode =
  | { readonly kind: 'thinking'; readonly id: string; readonly thought: ThinkingMessage }
  | { readonly kind: 'tool'; readonly id: string; readonly tool: ToolMessage }
  | { readonly kind: 'view_images'; readonly id: string; readonly tools: readonly ToolMessage[] };

/** Coalesce ONLY immediately adjacent `view_image` calls into a strip while preserving exact chronological order. */
function buildChronologicalExecNodes(items: readonly ExecTimelineItem[]): readonly ExecRenderNode[] {
  const nodes: ExecRenderNode[] = [];
  let imageBatch: ToolMessage[] = [];

  const flushImages = (): void => {
    if (imageBatch.length === 0) return;
    nodes.push({
      kind: 'view_images',
      id: `imgs:${imageBatch[0]!.id}`,
      tools: imageBatch,
    });
    imageBatch = [];
  };

  for (const item of items) {
    if (item.kind === 'tool' && isViewImageTool(item.tool)) {
      imageBatch.push(item.tool);
      continue;
    }
    flushImages();
    if (item.kind === 'thinking') {
      nodes.push({ kind: 'thinking', id: item.id, thought: item.thought });
    } else {
      nodes.push({ kind: 'tool', id: item.id, tool: item.tool });
    }
  }
  flushImages();
  return nodes;
}

function ThoughtStatusBadge({
  thought,
  active,
}: {
  readonly thought: ThinkingMessage;
  readonly active: boolean;
}): ReactElement {
  const live = active && thought.partial === true;
  return (
    <span className={`side-process__thought-badge${live ? ' is-live' : ''}`}>
      {live ? '思考中' : '已思考'}
    </span>
  );
}

/**
 * Default-collapsed execution block beneath a milestone summary.
 * Contains all operations (including `view_image`), thoughts (`思考中`/`已思考`), and thumbnails
 * in strict chronological event order. Clicking any non-image/thought item locks onto it in the Right Panel.
 */
function SideExecutionBlock({
  items,
  turnId,
  active,
  turnRecovered,
  workspacePath,
  onOpenArtifact,
  onInspectInSidePanel,
}: {
  readonly items: readonly ExecTimelineItem[];
  readonly turnId: string;
  readonly active: boolean;
  readonly turnRecovered: boolean;
  readonly workspacePath?: string;
  readonly onOpenArtifact?: (path: string) => void;
  readonly onInspectInSidePanel?: (turnId: string, target?: InspectReasoningTarget) => void;
}): ReactElement {
  const [open, setOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [followBottom, setFollowBottom] = useState(true);

  const tools = useMemo(
    () =>
      items
        .filter((item): item is Extract<ExecTimelineItem, { kind: 'tool' }> => item.kind === 'tool')
        .map((item) => item.tool),
    [items],
  );
  const thoughts = useMemo(
    () =>
      items
        .filter((item): item is Extract<ExecTimelineItem, { kind: 'thinking' }> => item.kind === 'thinking')
        .map((item) => item.thought),
    [items],
  );
  const nodes = useMemo(() => buildChronologicalExecNodes(items), [items]);

  useEffect(() => {
    if (!open || !active || !followBottom) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [open, active, followBottom, items.length]);

  const handleScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    setFollowBottom(distance <= 20);
  };

  const totalMs = tools.reduce(
    (sum, tool) => (typeof tool.durationMs === 'number' && tool.durationMs > 0 ? sum + tool.durationMs : sum),
    0,
  );
  const groupDuration = formatDuration(totalMs);
  const groupHasError = !turnRecovered && tools.some((tool) => tool.status === 'error');
  const groupLabel = executionSummaryLabel(tools, thoughts);

  return (
    <div className={`side-process__exec-group${groupHasError ? ' is-error' : ''}${open ? ' is-open' : ''}`}>
      <button
        type="button"
        className="side-process__exec-btn"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="side-process__exec-label">{groupLabel}</span>
        {groupDuration && <span className="side-process__exec-meta">{groupDuration}</span>}
        <span className={`side-process__exec-chevron${open ? ' is-open' : ''}`} aria-hidden="true">
          ›
        </span>
      </button>

      {open && (
        <div
          ref={scrollRef}
          className="side-process__exec-box"
          onScroll={handleScroll}
          aria-label="阶段执行记录"
        >
          {nodes.map((node) => {
            if (node.kind === 'view_images') {
              return (
                <SideImageGroupRow
                  key={node.id}
                  tools={node.tools}
                  turnId={turnId}
                  turnRecovered={turnRecovered}
                  workspacePath={workspacePath}
                  onOpenArtifact={onOpenArtifact}
                  onInspectInSidePanel={onInspectInSidePanel}
                />
              );
            }

            if (node.kind === 'thinking') {
              const preview = compactText(
                node.thought.preview.trim() || node.thought.summary.trim(),
                88,
              );
              return (
                <button
                  key={node.id}
                  type="button"
                  className="side-process__thought-row"
                  onClick={() => onInspectInSidePanel?.(turnId, { thoughtId: node.thought.id })}
                  title="点击在右侧栏定位查看完整思考"
                >
                  <ThoughtStatusBadge thought={node.thought} active={active} />
                  {preview && (
                    <span className="side-process__thought-preview">{preview}</span>
                  )}
                  <span className="side-process__row-arrow" aria-hidden="true">›</span>
                </button>
              );
            }

            const tool = node.tool;
            const verb = toolEventVerb(tool.tool);
            const target = toolTargetText(tool);
            const isError = !turnRecovered && tool.status === 'error';
            const isInterrupted = tool.status === 'interrupted';
            const meta = isError ? '异常' : isInterrupted ? '已中断' : formatDuration(tool.durationMs);

            return (
              <div key={tool.id} className={`side-process__tool-item${isError ? ' is-error' : ''}`}>
                <button
                  type="button"
                  className="side-process__tool-btn"
                  onClick={() => onInspectInSidePanel?.(turnId, { toolId: tool.id })}
                  title="点击在右侧详情中展开查看"
                >
                  <span className="side-process__tool-verb">{verb}</span>
                  {target && <span className="side-process__tool-target">{target}</span>}
                  {meta && <span className="side-process__tool-meta">{meta}</span>}
                  <span className="side-process__row-arrow" aria-hidden="true">›</span>
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function SideCompactionRow({ message }: { readonly message: CompactionMessage | NoticeMessage }): ReactElement {
  const [open, setOpen] = useState(false);
  if (message.kind === 'notice') {
    const pres = compactionNoticePresentation(message.text);
    if (pres?.state === 'running') {
      return (
        <div className="side-process__compaction side-process__compaction--running">
          <Loader size={12} strokeWidth={1.9} className="code-reasoning__state--running" aria-hidden="true" />
          <span>正在压缩上下文</span>
        </div>
      );
    }
    if (pres?.state === 'failed') {
      return (
        <div className="side-process__compaction side-process__compaction--failed">
          <button
            type="button"
            className="side-process__compaction-btn"
            aria-expanded={open}
            onClick={() => setOpen((prev) => !prev)}
          >
            <span>上下文压缩未完成</span>
          </button>
          {open && pres.detail.trim() && (
            <pre className="side-process__detail-plain">{pres.detail}</pre>
          )}
        </div>
      );
    }
  }

  const before = message.kind === 'compaction' ? formatTokens(message.tokensBefore) : '';
  const after = message.kind === 'compaction' ? formatTokens(message.tokensAfter) : '';
  const usage = before && after ? `${before} → ${after} tokens` : before || after;

  return (
    <div className="side-process__compaction">
      <span className="side-process__compaction-title">上下文已压缩</span>
      {usage && <span className="side-process__compaction-usage">{usage}</span>}
    </div>
  );
}

function SideTurnProcessBlockImpl(props: SideTurnProcessBlockProps): ReactElement {
  // Open while live (`props.active`); once settled (`!props.active`), collapse the entire block by default.
  const [openWhenActive, setOpenWhenActive] = useState<boolean | null>(null);
  const [openWhenSettled, setOpenWhenSettled] = useState(false);
  const expanded = props.active ? (openWhenActive ?? true) : openWhenSettled;

  const tools = useMemo(
    () => props.entries.filter((entry): entry is ToolMessage => entry.kind === 'tool'),
    [props.entries],
  );
  const runningTool = useMemo(
    () => [...tools].reverse().find((entry) => entry.status === 'running' || entry.status === 'pending'),
    [tools],
  );

  // Exclude the single actively-streaming tail entry from settled rows while running
  // so it streams cleanly in the bottom live bar without duplicating.
  const settledBodyInput = useMemo(() => {
    if (!props.active) return props.entries;
    const tail = props.entries.at(-1);
    if (runningTool) return props.entries.filter((entry) => entry !== runningTool);
    if (tail?.kind === 'thinking' && tail.partial === true) {
      return props.entries.slice(0, -1);
    }
    return props.entries;
  }, [props.entries, props.active, runningTool]);

  const bodyRows = useMemo(() => buildSideBodyRows(settledBodyInput), [settledBodyInput]);

  const turnRecovered = props.turnRecovered === true;
  const hasError = !props.active && !turnRecovered && tools.some((entry) => entry.status === 'error');
  const interrupted = !props.active && tools.some((entry) => entry.status === 'interrupted');
  const takeoverLabel = useMemo(() => takeoverBadgeLabel(props.entries), [props.entries]);
  const elapsedLabel = formatTurnElapsed(props.elapsedMs);

  const topTitle = (() => {
    if (props.active) return liveStageTitle(runningTool);
    if (interrupted) return '执行已中断';
    if (hasError) return '操作需要处理';
    if (elapsedLabel) return `用时 ${elapsedLabel}`;
    if (tools.length > 0) return `已思考 · ${tools.length} 次操作`;
    return '思考过程';
  })();

  const liveThinking = useMemo(() => {
    if (!props.active || runningTool) return undefined;
    const tail = props.entries.at(-1);
    if (tail?.kind === 'thinking') return tail;
    for (let i = props.entries.length - 1; i >= 0; i -= 1) {
      const e = props.entries[i];
      if (e?.kind === 'thinking') return e;
    }
    return undefined;
  }, [props.active, props.entries, runningTool]);

  const liveTailText = props.active
    ? (runningTool
      ? toolTargetText(runningTool)
      : (liveThinking?.preview.trim() || liveThinking?.summary.trim() || ''))
    : '';
  const streamedLiveTail = useStreamedText(
    `${props.turnId}:side-live-bottom`,
    liveTailText,
    props.active && !runningTool,
  );
  const liveVeilSlice = useMemo(() => {
    const clean = streamedLiveTail.replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    return clean.length > 108 ? clean.slice(-108) : clean;
  }, [streamedLiveTail]);

  const liveBottomLabel = runningTool ? liveStageTitle(runningTool) : '思考中';

  if (props.entries.length === 0) return <></>;

  const showBody = expanded && bodyRows.length > 0;

  return (
    <section
      className={`side-process${props.active ? ' side-process--active' : ''}${showBody ? ' side-process--open' : ''}${hasError ? ' side-process--error' : ''}`}
      role="listitem"
      aria-label="执行过程"
      data-turn-id={props.turnId}
      data-inspected={props.inspected ? 'true' : undefined}
    >
      <div className="side-process__top-row">
        <button
          type="button"
          className="side-process__top-btn"
          aria-expanded={expanded}
          onClick={() => {
            if (props.active) setOpenWhenActive(!expanded);
            else setOpenWhenSettled((prev) => !prev);
          }}
        >
          {props.active && (
            <Loader
              size={13}
              strokeWidth={1.9}
              className="code-reasoning__state--running side-process__spinner"
              aria-hidden="true"
            />
          )}
          <span className={`side-process__top-title${props.active ? ' code-reasoning__shimmer' : ''}`}>
            {topTitle}
          </span>
          {props.active && tools.length > 0 && (
            <span className="side-process__top-count">{tools.length} 次操作</span>
          )}
          {takeoverLabel !== null && (
            <span
              className="side-process__takeover"
              title={`${takeoverLabel} · 后续操作已转为逐次审批`}
            >
              {takeoverLabel}
            </span>
          )}
          {bodyRows.length > 0 && (
            <span className={`side-process__chevron${expanded ? ' is-open' : ''}`} aria-hidden="true">
              ⌄
            </span>
          )}
        </button>

        {props.onInspectInSidePanel && (
          <button
            type="button"
            className={`side-process__inspect-link${props.inspected ? ' is-inspected' : ''}`}
            onClick={() => props.onInspectInSidePanel?.(props.turnId)}
            title="在右侧栏查看完整思考与执行细节"
          >
            右侧详情
          </button>
        )}
      </div>

      {showBody && (
        <div className="side-process__viewport" aria-label="思考摘要与执行记录">
          {bodyRows.map((row, index) => {
            if (row.kind === 'summary') {
              return (
                <SideSummaryLine
                  key={row.id}
                  turnId={props.turnId}
                  summaryId={row.id}
                  text={row.text}
                  streaming={props.active && index === bodyRows.length - 1}
                />
              );
            }
            if (row.kind === 'compaction') {
              return <SideCompactionRow key={row.id} message={row.message} />;
            }
            return (
              <SideExecutionBlock
                key={row.id}
                items={row.items}
                turnId={props.turnId}
                active={props.active}
                turnRecovered={turnRecovered}
                workspacePath={props.workspacePath}
                onOpenArtifact={props.onOpenArtifact}
                onInspectInSidePanel={props.onInspectInSidePanel}
              />
            );
          })}
        </div>
      )}

      {props.active && (
        <button
          type="button"
          className="side-process__live-bottom"
          onClick={() => props.onInspectInSidePanel?.(props.turnId)}
        >
          <Loader
            size={12}
            strokeWidth={1.9}
            className="code-reasoning__state--running side-process__spinner"
            aria-hidden="true"
          />
          <span className="side-process__live-label code-reasoning__shimmer">
            {liveBottomLabel}
          </span>
          {liveVeilSlice && (
            <span className="code-reasoning__live-veil" aria-hidden="true">
              <span className="code-reasoning__live-veil-text">{liveVeilSlice}</span>
            </span>
          )}
        </button>
      )}
    </section>
  );
}

export const SideTurnProcessBlock = memo(
  SideTurnProcessBlockImpl,
  function areSideProcessPropsEqual(a: SideTurnProcessBlockProps, b: SideTurnProcessBlockProps): boolean {
    if (
      a.active !== b.active ||
      a.turnId !== b.turnId ||
      a.elapsedMs !== b.elapsedMs ||
      a.workspacePath !== b.workspacePath ||
      a.onOpenArtifact !== b.onOpenArtifact ||
      a.turnRecovered !== b.turnRecovered ||
      a.inspected !== b.inspected ||
      a.onInspectInSidePanel !== b.onInspectInSidePanel
    ) {
      return false;
    }
    if (a.entries === b.entries) return true;
    if (a.entries.length !== b.entries.length) return false;
    for (let i = 0; i < a.entries.length; i += 1) {
      if (a.entries[i] !== b.entries[i]) return false;
    }
    return true;
  },
);
SideTurnProcessBlock.displayName = 'SideTurnProcessBlock';
