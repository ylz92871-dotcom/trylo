import {
  useContext,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
} from 'react'
import type { CodeMode, TopLevelMode } from '../../host-adapter/types'
import type { ChatMessage } from './types'
import type { Attachment, FailedAttachment } from '../../host-adapter/attachment-utils'
import { ArrowUp, Plus, ChevronDown, Code2, PanelsTopLeft, MoreHorizontal } from 'lucide-react'
import { ComposerLayoutContext } from './composer-layout'
import { WorkspacePicker } from './WorkspacePicker'
import { ModePopover } from './ModePopover'
import { ModelSelector, type ModelChoice } from './ModelSelector'
import { PermissionLevelPicker } from './PermissionLevelPicker'
import { ToolProfileChip } from './ToolProfileChip'
import { StopRunButton } from './StopRunButton'
import {
  LearningStatusChip,
  type LearningStatusChipProps,
} from '../user-learning/LearningStatusChip'
import { LearningDirectiveMenu } from '../user-learning/LearningDirectiveMenu'
import type { LearningDirective } from '../../user-learning/types'
import { AttachmentList } from './AttachmentList'
import { ContextRing } from '../app-shell/ContextRing'
import { activeCompactionNotice } from './compaction-message-reducer'
import type { ConversationRunViewState } from './view-state'
import type { PermissionLevel } from '../../permission/permission-policy'
import { GoalControl } from './GoalControl'
import { ComposerActions } from './ComposerActions'
import { isGoalSnapshot, type GoalControl as GoalAction } from '../../domain/goal'
import { formatShortcut, isImeComposing, isMacPlatform } from '../../utils/platform'
import {
  detectTriggerAtCaret,
  measureCaretCoords,
  type CaretCoords,
  type CaretTrigger,
} from './caret-position'
import { CaretSuggestions, type SlashSuggestion } from './CaretSuggestions'

const CODE_LABEL: Record<CodeMode, string> = {
  agent: '执行',
  chat: '对话',
  plan: '计划',
  cognition: '偏好',
}
const CODE_PLACEHOLDER: Record<CodeMode, string> = {
  agent: '描述任务，或添加文件…',
  chat: '讨论代码，或描述你遇到的问题…',
  plan: '说说你想实现什么，我们先梳理方案…',
  cognition: '说说你希望 Trylo 怎样与你合作…',
}

export interface InputBarProps {
  readonly onGoalAction?: (action: GoalAction) => Promise<void>
  /**
   * Code exposes the Chat / Plan / Agent selector. Work is a separate
   * conversation kind, so it gets a non-interactive marker instead of
   * inheriting Code-only controls.
   */
  readonly conversationKind?: 'code' | 'work'
  readonly onTopModeChange?: (mode: TopLevelMode) => void
  readonly codeMode: CodeMode
  readonly onCodeModeChange: (mode: CodeMode) => void
  readonly onSend: (text: string) => void
  /**
   * 2026-08-28 (Work chat-mode split): the explicit 任务
   * send. Rendered under the composer (Work only) as the
   * one VISIBLE work trigger — the default ⏎ send is a
   * conversation message. Same gating as `canSend`.
   */
  readonly onRunAsTask?: (text: string) => void
  /** TRYLO-DUAL-SURFACE-SPEC §3.4: Work fifth-mode entry ("聊聊你怎么做
   *  报告"), rendered in the Work options disclosure. Absent ⇒ the Work bar is a pure
   *  Work sender with no Cognition entry. */
  readonly onOpenCognition?: () => void
  /** §3.4: disables the Work Cognition entry when User Cognition is off. */
  readonly cognitionEnabled?: boolean
  readonly text: string
  readonly onTextChange: (text: string) => void
  readonly canSend?: boolean
  /** M4-B: Work stop → `WorkRuntime.cancelTask`. Rendered
   *  by the ProcessHeader while a Work run is active. */
  readonly onStop?: () => void
  /** 2026-09-03 (run controls §UI-B): when a Code run is live and the user
   *  queued messages behind it, show a compact pill with the count and an
   *  explicit interrupt affordance (default is queue, interrupt is opt-in). */
  readonly queuedCount?: number
  readonly onInterruptQueued?: () => void
  /** Messages rendered above — used to derive run stats for the status line. */
  readonly messages: readonly ChatMessage[]
  /** True when the agent is currently running. */
  readonly running: boolean
  /** True when the agent is in an error state. Wins over running. */
  readonly error?: boolean
  /** Workspace root. Shown in the status line when idle. */
  readonly workspace?: string
  /** P2 (spec §3.2): the effective UI permission level.
   *  The chip's controlled value is owned by the parent
   *  (App.tsx). The picker is a pure renderer; it never
   *  resolves effective level itself. */
  readonly permissionLevel: PermissionLevel
  /** Where the effective level came from. The picker shows
   *  the source inside the menu footer so the user always
   *  knows whether the chip is following the global default
   *  or a per-conversation override. */
  readonly permissionSource: 'settings' | 'conversation'
  /** True when a run is in flight AND the next turn will use
   *  a different level. The chip shows "下轮生效" without
   *  changing the controlled value. */
  readonly permissionPendingNextTurn?: boolean
  /** P2 (spec §3.2): user-picked level change. The parent
   *  decides whether to apply it now or queue for the next
   *  turn. */
  readonly onPermissionLevelChange: (level: PermissionLevel) => void
  /**
   * v1.16.5+ (spec §5.3): the already-derived visible run
   * state, forwarded to the ProcessHeader so the header
   * does not re-derive it. Optional — the header falls
   * back to its own derivation when absent.
   */
  readonly viewState?: ConversationRunViewState
  // v1.16.0: ring data. Sourced from App.tsx, which
  // derives `contextUsed` from the latest TurnMessage's
  // usage.input_tokens and `contextWindow` from the
  // active model (contextWindowFor).
  readonly contextUsed: number
  readonly contextWindow: number
  readonly model: string
  /**
   * v-modelsel: model picker chip (Code + Work action rows).
   * `configuredModel` is the user's own model (settings.apiModel);
   * `poolModel` is the active built-in pool override
   * (settings.poolModel; '' = not on pool). The effective model for
   * a run is poolModel || configuredModel. The chip is only rendered
   * when `onSelectPool` is provided.
   */
  readonly configuredModel?: string
  readonly poolModel?: string
  readonly savedProfiles?: readonly ModelChoice[]
  readonly activeProfileId?: string
  readonly onSelectConfigured?: () => void
  readonly onSelectPool?: (model: string) => void
  readonly onSelectProfile?: (id: string) => void
  readonly compactAvailable?: boolean
  readonly contextUnknown?: boolean
  // v1.16.2: attachments. The chips render between
  // the input row and the action row; the 📎 button
  // sits to the LEFT of the + mode button and opens
  // the Tauri file picker (App.tsx wires the handler).
  // P2-1 Work Package B: BOTH surfaces render the same
  // button + strip — the capability comes from the host
  // props, not from a hardcoded surface check.
  readonly attachments: readonly Attachment[]
  readonly onAddAttachment: () => void
  readonly onPasteAttachments?: (files: readonly File[]) => void
  readonly onRemoveAttachment: (id: string) => void
  // v1.16.2.6: 1.16.2.6: forwarded to AttachmentList so
  // it can render a "Reading N file(s)…" chip with a
  // spinner while the desktop is reading file bytes.
  readonly attachmentLoading?: number
  // v1.16.2.6: visible error feedback. App.tsx records
  // each failed attachment (stat error, too big,
  // unreadable format) into this list. Rendered as red
  // error chips in AttachmentList. User can dismiss.
  readonly failed?: readonly FailedAttachment[]
  readonly onDismissFailed?: (id: string) => void
  // P2-1 Work Package B: retry a retryable failure (Work
  // staging transient errors). Renders a ↻ on the failed
  // chip when the failure is retryable.
  readonly onRetryFailed?: (id: string) => void
  // v1.16.3: Tauri drag-drop highlight. When true,
  // the input row shows a dashed overlay ("Drop files
  // to attach"). Driven by App.tsx's Tauri
  // onDragDropEvent handler.
  readonly isDragging?: boolean
  // v1.16.2.1: manual compaction is now triggered by
  // clicking the ring itself (it opens a popover with
  // usage + a "Compact now" button). The action-row
  // CompactButton is gone — single point of interaction.
  readonly onCompact: () => void
  /** Tool-profile chip (Work composer only). The requested profile id
   *  driving this run's MCP servers — App derives it from settings via
   *  workProfileIdFor. Absent ⇒ no chip (the Code surface mounts no
   *  trylo servers, so there is nothing to show). */
  readonly toolProfileId?: string | null
  /** Opens Settings (the profile toggles live there). Absent ⇒ the
   *  chip popover is read-only. */
  readonly onOpenToolSettings?: () => void
  // v1.16.2.2: forwarded so the ring can show a
  // "no live CLI" hint when the user clicks Compact
  // in a dev session with no Tauri spawn.
  readonly activeProcessId: string | null
  /** User Learning status chip. Opens the inspector; Code and Work share it. */
  readonly learning?: LearningStatusChipProps
  /** One-shot behavior for the next accepted Code/Work send. */
  readonly learningDirective?: LearningDirective
  readonly onLearningDirectiveChange?: (value: LearningDirective | undefined) => void
}

export function InputBar(props: InputBarProps): ReactElement {
  const layout = useContext(ComposerLayoutContext)
  const isStart = layout === 'start'
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const plusRef = useRef<HTMLButtonElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const caretKeyHandlerRef = useRef<
    ((event: KeyboardEvent<HTMLTextAreaElement>) => boolean) | null
  >(null)
  const [caretTrigger, setCaretTrigger] = useState<CaretTrigger | null>(null)
  const [caretCoords, setCaretCoords] = useState<CaretCoords | null>(null)
  const isWork = props.conversationKind === 'work'
  const isMac = isMacPlatform()
  const enterShortcut = formatShortcut(['Enter'])
  const canSend =
    props.canSend !== false && props.text.trim().length > 0 && (props.attachmentLoading ?? 0) === 0
  const showStop = props.running && props.onStop !== undefined && props.text.trim().length === 0
  const resize = useCallback((el: HTMLTextAreaElement | null) => {
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.max(26, Math.min(el.scrollHeight, 160))}px`
    el.style.overflowY = el.scrollHeight > 160 ? 'auto' : 'hidden'
  }, [])
  useEffect(() => {
    resize(textareaRef.current)
  }, [props.text, resize])

  const syncCaretSuggestion = useCallback((el: HTMLTextAreaElement | null, value: string): void => {
    if (!el) {
      setCaretTrigger(null)
      return
    }
    const caret = el.selectionStart ?? value.length
    const next = detectTriggerAtCaret(value, caret)
    setCaretTrigger(next)
    if (next) {
      setCaretCoords(measureCaretCoords(el, next.start))
    } else {
      setCaretCoords(null)
    }
  }, [])

  // Host draft/session reconciliation may replace the controlled value after focus.
  useEffect(() => {
    const field = textareaRef.current
    if (field && document.activeElement === field) syncCaretSuggestion(field, props.text)
  }, [props.text, syncCaretSuggestion])

  const insertFileMention = useCallback(
    (relativePath: string, trigger: CaretTrigger): void => {
      const formatted = `@${relativePath} `
      const nextText = `${props.text.slice(0, trigger.start)}${formatted}${props.text.slice(trigger.end)}`
      const nextCaret = trigger.start + formatted.length
      props.onTextChange(nextText)
      setCaretTrigger(null)
      requestAnimationFrame(() => {
        const input = textareaRef.current
        if (!input) return
        input.focus()
        input.setSelectionRange(nextCaret, nextCaret)
      })
    },
    [props],
  )

  const slashCommands = useMemo<readonly SlashSuggestion[]>(
    () => [
      {
        id: 'goal',
        command: '/goal',
        label: '开启持久化目标',
        description: '设定连续推进的长期目标 (/goal)',
        enabled: Boolean(props.onGoalAction),
        reason: '当前模式暂不支持目标',
        insertText: '/goal ',
      },
      {
        id: 'plan',
        command: '/plan',
        label: '切换到计划模式',
        description: '先梳理方案，再执行修改',
        enabled: true,
        run: () => {
          if (isWork) props.onTopModeChange?.('code')
          props.onCodeModeChange('plan')
        },
      },
      {
        id: 'agent',
        command: '/agent',
        label: '切换到执行模式',
        description: '自主读写文件并运行命令',
        enabled: true,
        run: () => {
          if (isWork) props.onTopModeChange?.('code')
          props.onCodeModeChange('agent')
        },
      },
      {
        id: 'chat',
        command: '/chat',
        label: '切换到对话模式',
        description: '仅讨论思路，不修改文件',
        enabled: true,
        run: () => {
          if (isWork) props.onTopModeChange?.('code')
          props.onCodeModeChange('chat')
        },
      },
      {
        id: 'compact',
        command: '/compact',
        label: '压缩上下文',
        description: '整理当前会话上下文窗口',
        enabled: !props.running && props.compactAvailable !== false,
        reason: props.running ? '任务运行中暂不可压缩' : '当前无活跃对话进程可压缩',
        run: () => props.onCompact(),
      },
      {
        id: 'work',
        command: '/work',
        label: '切换到 Work 模式',
        description: '进入文档、表格与成果工作台',
        enabled: Boolean(props.onTopModeChange),
        reason: '当前未接入模式切换',
        run: () => props.onTopModeChange?.('work'),
      },
      {
        id: 'code',
        command: '/code',
        label: '切换到 Code 模式',
        description: '进入代码编辑与终端工作台',
        enabled: Boolean(props.onTopModeChange),
        reason: '当前未接入模式切换',
        run: () => props.onTopModeChange?.('code'),
      },
    ],
    [isWork, props],
  )

  const selectSlash = useCallback(
    (item: SlashSuggestion, trigger: CaretTrigger, openGoal?: () => void): void => {
      setCaretTrigger(null)
      if (item.id === 'goal' && openGoal) {
        const cleaned =
          `${props.text.slice(0, trigger.start)}${props.text.slice(trigger.end)}`.trim()
        props.onTextChange(cleaned)
        openGoal()
        return
      }
      if (item.run) {
        const cleaned = `${props.text.slice(0, trigger.start)}${props.text.slice(trigger.end)}`
        props.onTextChange(cleaned)
        item.run()
        return
      }
      const replacement = item.insertText ?? `${item.command} `
      const nextText = `${props.text.slice(0, trigger.start)}${replacement}${props.text.slice(trigger.end)}`
      const nextCaret = trigger.start + replacement.length
      props.onTextChange(nextText)
      requestAnimationFrame(() => {
        const input = textareaRef.current
        if (!input) return
        input.focus()
        input.setSelectionRange(nextCaret, nextCaret)
      })
    },
    [props],
  )

  const send = (openGoal?: () => void): void => {
    if (!canSend) return
    setCaretTrigger(null)
    if (openGoal && /^\/goal(?:\s|$)/.test(props.text.trim())) {
      openGoal()
      return
    }
    props.onSend(props.text.trim())
  }
  const submit = (event: FormEvent, openGoal?: () => void): void => {
    event.preventDefault()
    send(openGoal)
  }
  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>, openGoal?: () => void): void => {
    if (caretKeyHandlerRef.current?.(event)) return
    if (event.key === 'Enter' && !event.shiftKey && !isImeComposing(event)) {
      event.preventDefault()
      send(openGoal)
    }
  }
  const paste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (!props.onPasteAttachments) return
    // Some clipboard providers expose only items, others populate files too.
    // Prefer files so a single image exposed in both lists is attached once.
    const files = Array.from(event.clipboardData.files ?? [])
    if (files.length === 0) {
      for (const item of Array.from(event.clipboardData.items ?? [])) {
        if (item.kind !== 'file') continue
        const file = item.getAsFile()
        if (file) files.push(file)
      }
    }
    if (files.length === 0) return
    event.preventDefault()
    props.onPasteAttachments(files)
    const text = event.clipboardData.getData('text/plain')
    if (text) {
      const input = event.currentTarget
      const start = input.selectionStart
      props.onTextChange(props.text.slice(0, start) + text + props.text.slice(input.selectionEnd))
      requestAnimationFrame(() => input.setSelectionRange(start + text.length, start + text.length))
    }
  }
  const modeControl = (
    <div className="input-bar__mode-anchor">
      <button
        ref={plusRef}
        type="button"
        className="input-bar__mode"
        aria-label={`任务类型: ${isWork ? 'Work' : 'Code'}`}
        aria-haspopup="menu"
        aria-expanded={popoverOpen}
        onClick={() => setPopoverOpen((open) => !open)}
      >
        {isWork ? <PanelsTopLeft size={14} /> : <Code2 size={14} />}
        <span>
          {isWork ? 'Work' : 'Code'}
          {!isWork && props.codeMode !== 'agent' ? ` · ${CODE_LABEL[props.codeMode]}` : ''}
        </span>
        <ChevronDown size={12} />
      </button>
      {popoverOpen && (
        <ModePopover
          current={props.codeMode}
          kind={isWork ? 'work' : 'code'}
          onKindChange={props.onTopModeChange}
          onSelect={props.onCodeModeChange}
          onClose={() => setPopoverOpen(false)}
          anchorRef={plusRef}
        />
      )}
    </div>
  )
  const modelControl = props.onSelectPool && (
    <ModelSelector
      configuredModel={props.configuredModel ?? ''}
      poolModel={props.poolModel ?? ''}
      savedProfiles={props.savedProfiles}
      activeProfileId={props.activeProfileId ?? ''}
      onSelectConfigured={props.onSelectConfigured ?? (() => undefined)}
      onSelectPool={props.onSelectPool}
      onSelectProfile={props.onSelectProfile}
    />
  )
  const permissionControl = (
    <PermissionLevelPicker
      level={props.permissionLevel}
      source={props.permissionSource}
      pendingNextTurn={props.permissionPendingNextTurn}
      onChange={props.onPermissionLevelChange}
    />
  )
  const workspaceLabel = <WorkspacePicker workspace={props.workspace} />
  const compacting = activeCompactionNotice(props.messages, props.running) !== undefined
  const showContext = props.contextUsed > 0 || props.contextUnknown || compacting
  const moreControl = (props.learning ||
    props.onLearningDirectiveChange ||
    (isWork && props.onOpenCognition)) && (
    <button
      type="button"
      className="input-bar__more"
      title="学习与协作选项"
      aria-label="学习与协作选项"
      aria-expanded={detailsOpen}
      onClick={() => setDetailsOpen((open) => !open)}
    >
      <MoreHorizontal size={16} />
    </button>
  )
  const composer = (openGoal?: () => void): ReactElement => (
    <form
      className={`input-bar${isWork ? ' input-bar--work' : ''}${props.isDragging ? ' input-bar--dragging' : ''}`}
      onSubmit={(event) => submit(event, openGoal)}
    >
      <CaretSuggestions
        trigger={caretTrigger}
        coords={caretCoords}
        textareaRef={textareaRef}
        workspace={props.workspace}
        slashCommands={slashCommands}
        keyHandlerRef={caretKeyHandlerRef}
        onInsertFile={insertFileMention}
        onSelectSlash={(item, trigger) => selectSlash(item, trigger, openGoal)}
        onDismiss={() => setCaretTrigger(null)}
      />
      <textarea
        ref={textareaRef}
        className="input-bar__input"
        value={props.text}
        onChange={(event) => {
          const nextVal = event.target.value
          props.onTextChange(nextVal)
          syncCaretSuggestion(event.currentTarget, nextVal)
        }}
        onFocus={(event) => syncCaretSuggestion(event.currentTarget, props.text)}
        onClick={(event) => syncCaretSuggestion(event.currentTarget, props.text)}
        onKeyUp={(event) => {
          const typed = event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey
          if (
            !isImeComposing(event) &&
            document.activeElement === event.currentTarget &&
            (typed ||
              ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Backspace', 'Delete'].includes(event.key))
          ) {
            syncCaretSuggestion(event.currentTarget, event.currentTarget.value)
          }
        }}
        onKeyDown={(event) => keyDown(event, openGoal)}
        onPaste={paste}
        placeholder={
          props.viewState === 'awaiting_input'
            ? '直接回复，任务会从这里继续…'
            : props.running
              ? isMac
                ? `输入调整方向，${enterShortcut} 发送后续消息…`
                : '输入调整方向，Enter 发送后续消息…'
              : isWork
                ? '描述你想完成的工作，或添加资料…'
                : CODE_PLACEHOLDER[props.codeMode]
        }
        rows={1}
        spellCheck={false}
        autoComplete="off"
        aria-label="Message"
      />
      <AttachmentList
        attachments={props.attachments}
        onRemove={props.onRemoveAttachment}
        loading={props.attachmentLoading}
        failed={props.failed}
        onDismissFailed={props.onDismissFailed}
        onRetryFailed={props.onRetryFailed}
      />
      <div className="input-bar__toolbar">
        {openGoal ? (
          <ComposerActions onAdd={props.onAddAttachment} onGoal={openGoal} />
        ) : (
          <button
            type="button"
            className="input-bar__attach"
            onClick={props.onAddAttachment}
            title="添加文件或图片"
            aria-label="Attach files"
          >
            <Plus size={18} />
          </button>
        )}
        {isStart ? permissionControl : modeControl}
        {isStart && moreControl}
        {props.running && (props.queuedCount ?? 0) > 0 && (
          <span className="input-bar__queued" role="status">
            {props.queuedCount} 条已排队
            {props.onInterruptQueued && (
              <button type="button" onClick={props.onInterruptQueued}>
                立即打断
              </button>
            )}
          </span>
        )}
        <div className="input-bar__trailing">
          {modelControl}
          {!showStop && (
            <button
              type="button"
              onClick={() => send(openGoal)}
              className="input-bar__send"
              disabled={!canSend}
              title={props.running ? '发送（可排队或打断）' : '发送'}
              aria-label={props.running ? '发送（可排队或打断）' : '发送'}
            >
              <ArrowUp size={18} strokeWidth={2.2} />
            </button>
          )}
          {showStop && <StopRunButton className="input-bar__stop" onStop={props.onStop!} />}
        </div>
      </div>
    </form>
  )
  return (
    <div className="input-bar-wrapper" data-layout={layout}>
      {isStart && (
        <div className="input-bar__context">
          {workspaceLabel}
          {modeControl}
        </div>
      )}
      {props.onGoalAction && (isWork || props.codeMode === 'agent') ? (
        <GoalControl
          key={props.messages.find((message) => message.kind === 'goal')?.id ?? 'new-goal'}
          goal={
            [...props.messages]
              .reverse()
              .find(
                (message): message is import('./types').GoalMessage =>
                  message.kind === 'goal' && isGoalSnapshot(message.goal),
              )?.goal
          }
          draft={props.text}
          running={props.running}
          onAction={props.onGoalAction}
        >
          {(openGoal) => composer(openGoal)}
        </GoalControl>
      ) : (
        composer()
      )}
      {(!isStart || (isWork && props.toolProfileId) || showContext) && (
        <div className="input-bar__actions">
          {!isStart && (
            <>
              {permissionControl}
              {workspaceLabel}
            </>
          )}
          {isWork && props.toolProfileId && (
            <ToolProfileChip
              profileId={props.toolProfileId}
              onOpenSettings={props.onOpenToolSettings}
            />
          )}
          {!isStart && moreControl}
          <div className="input-bar__actions-spare" />
          {!isStart && <span className="input-bar__hint">{`${enterShortcut} 发送`}</span>}
          {showContext && (
            <ContextRing
              used={props.contextUsed}
              total={props.contextWindow}
              onCompact={props.onCompact}
              busy={compacting}
              unknown={props.contextUnknown}
              disabled={props.running || props.compactAvailable === false}
            />
          )}
        </div>
      )}
      {(props.learning || props.onLearningDirectiveChange || (isWork && props.onOpenCognition)) && (
        <div
          className={`disclosure${detailsOpen ? ' disclosure--open' : ''}`}
          aria-hidden={!detailsOpen}
          ref={(el) => {
            if (el) el.inert = !detailsOpen
          }}
        >
          <div className="disclosure__inner">
            <div className="input-bar__details">
              {props.learning && <LearningStatusChip {...props.learning} />}
              {props.onLearningDirectiveChange && (
                <LearningDirectiveMenu
                  value={props.learningDirective}
                  onChange={props.onLearningDirectiveChange}
                />
              )}
              {isWork && props.onOpenCognition && (
                <button
                  type="button"
                  className="input-bar__cognition-entry"
                  disabled={props.cognitionEnabled === false}
                  onClick={props.onOpenCognition}
                >
                  聊聊你怎么做报告
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
