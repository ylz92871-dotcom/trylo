import { SubagentDrafts } from './subagent-drafts'
import { RuntimeNotice } from './RuntimeNotice'
import { viewStateLabel } from './view-state'
// Trylo Desktop — AgentConversationSurface.
//
// v1.16.5+ (M3, W-UI-003): the ONE conversation layout
// Code and Work share. Previously the Work branch of
// ChatPanel wrapped a second tree (WorkPanel shell +
// its own MessageList/InputBar composition), which gave
// Work a second page hierarchy. The surface now owns:
//
//   EmptyState | MessageTimeline (single scroll owner)
//   run progress (StreamingIndicator inside the list)
//   Thinking / Plan / Tool / Artifact / Error rows
//     (all ChatMessage kinds — rendered by Message)
//   Composer (bottom)
//   optional slots: banner / corner (Diagnostics) /
//     mode chip / Artifact Dock
//
// Code and Work are CAPABILITIES feeding this surface:
// they provide runtime/domain data and capability
// actions, never a second layout.

import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react'
import { prefersReducedMotion } from '../../utils/use-presence-transition'
import { ComposerLayoutContext } from './composer-layout'
import { ConversationPresentation } from './ConversationPresentation'
import { Message } from './Message'
import type { ChatMessage } from './types'
import { MessageList } from './MessageList'
import { activeCompactionNotice, isPendingCompactionNotice } from './compaction-message-reducer'
import { deriveConversationRunViewState, type ConversationRunViewState } from './view-state'
import { ComposerInputRequests } from './ComposerInputRequests'
import { SubagentConversation } from './SubagentConversation'
import { AgentAvatarScope } from './AgentAvatar'
import { RailResizer } from '../app-shell/RailResizer'
import { extractReasoningTurns, ReasoningSidePanel } from './ReasoningSidePanel'
import {
  setReasoningDisplayMode,
  useReasoningDisplayMode,
} from '../../settings/reasoning-display-store'
import type { SendSubagentInput } from '../../host-adapter/subagent-contract'

const REASONING_WIDTH_KEY = 'trylo:reasoning-panel:width:v1'

function readReasoningWidth(): number {
  try {
    const raw = Number(localStorage.getItem(REASONING_WIDTH_KEY))
    if (Number.isFinite(raw) && raw >= 280 && raw <= 720) return Math.round(raw)
  } catch {
    /* session fallback */
  }
  return 400
}

export interface AgentConversationSurfaceProps {
  readonly onSubagentInput?: SendSubagentInput
  readonly surface: 'code' | 'work'
  readonly messages: readonly ChatMessage[]
  readonly running: boolean
  /** v1.16.5+ (spec §5.3): the shared visible run state —
   *  the single driver of the timeline footer indicator.
   *  Computed once by the capability (ChatPanel). */
  readonly viewState?: ConversationRunViewState
  /** Rendered instead of the timeline while the
   *  conversation is empty. */
  readonly emptyState: ReactNode
  /** The composer (InputBar) fully configured by the
   *  capability. */
  readonly composer: ReactNode
  /** Above the timeline — e.g. the Work API-key banner. */
  readonly bannerSlot?: ReactNode
  /** Top-right overlay — e.g. the Work Diagnostics
   *  toggle/drawer. Must not take layout space. */
  readonly cornerSlot?: ReactNode
  /** Between timeline and composer — Code's ModeChip. */
  readonly modeSlot?: ReactNode
  /** P2-1 (spec §9): the shared ResultDock slot between the timeline and
   *  the composer. Both Code and Work feed the same shell through their
   *  mode-specific content. */
  readonly resultDockSlot?: ReactNode
  /** P5 (spec §5.1): the Person surface keeps its existing layout; the
   *  status bar for an attached TeamRun sits BETWEEN ResultDock and the
   *  composer. Host-only — empty when no TeamRun is active. */
  readonly personTeamStatusBarSlot?: ReactNode
  /** §4.2: the in-task Cognition corner badge. Rendered as the last in-flow
   *  element so its 0-height box sits directly above the composer; the pill
   *  floats bottom-right. Must NOT take layout space. */
  readonly cognitionBadgeSlot?: ReactNode
  /** UL2-06: quiet, in-flow learning receipt rendered beside Cognition. */
  readonly learningReceiptSlot?: ReactNode
  // Code inline-edit pass-through (inert for Work).
  readonly editingMessageId?: string | null
  readonly onEditMessage?: (id: string) => void
  readonly onSaveEdit?: (text: string) => void
  readonly onCancelEdit?: () => void
  // Work inline-artifact pass-through (inert for Code).
  readonly artifactHost?: import('../../host-adapter/artifact-actions').ArtifactHost
  readonly onOpenArtifact?: (path: string) => void
  readonly workspacePath?: string
  // M4-E (spec §6.7 Core "approval / input"): inline
  // decision responders (inert for Code).
  readonly onRespondApproval?: import('./ApprovalCard').ApprovalCardProps['onRespond']
  readonly onRespondInputRequest?: import('./InputRequestCard').InputRequestCardProps['onRespond']
  // P3 (spec §3.3): open the right-side diff panel for a
  // pending approval's proposed change. The id is the
  // stable `approvalId` (Work) or `requestId` (Code). The
  // card forwards it; the host wires the open to the panel.
  readonly onOpenApprovalPreview?: (id: string) => void
  // 2026-08-28 (Work chat-mode split): task-suggestion chip
  // accept (inert for Code).
  // 2026-08-29 fix: id for dismiss without duplicate bubble.
  readonly onRunTaskSuggestion?: (text: string, id: string) => void
  /** PR-3 遗留收口: ToolCard runtime-artifact promote affordance
   *  (Work-only; Code conversations never receive it). */
  readonly onPromoteRuntimeArtifact?: (
    packageId: string,
    fileName: string,
  ) => Promise<{ ok: boolean; error?: string }>
  readonly onCognitionAnswer?: (id: string, text: string) => void
  readonly onCognitionDismiss?: (
    id: string,
    kind: 'dismiss' | 'not_now' | 'snooze' | 'dont_ask_similar',
  ) => void
  readonly onLearningImpactResolve?: (id: string, acceptPersonalization: boolean) => void
}

export function AgentConversationSurface(props: AgentConversationSurfaceProps): ReactElement {
  const presentation = useContext(ConversationPresentation)
  const timelineMessages = useMemo(() => {
    const active = activeCompactionNotice(props.messages, props.running)
    return props.messages.filter(
      (message) =>
        message.kind !== 'input_request' &&
        (!isPendingCompactionNotice(message) || message === active),
    )
  }, [props.messages, props.running])
  // Waiting state still reads the complete history, including composer questions.
  const viewState =
    props.viewState ??
    deriveConversationRunViewState({
      messages: props.messages,
      running: props.running,
    })
  const observeEnvironment = presentation.observeEnvironment
  useEffect(() => {
    observeEnvironment?.({
      onOpenArtifact: props.onOpenArtifact,
      artifactHost: props.artifactHost,
      workspacePath: props.workspacePath,
    })
  }, [observeEnvironment, props.onOpenArtifact, props.artifactHost, props.workspacePath])
  const embeddedTimeline =
    typeof presentation.timeline === 'function'
      ? presentation.timeline(timelineMessages, {
          ...props,
          renderEvent: (message) => <Message {...props} message={message} />,
        })
      : presentation.timeline
  const isEmpty = props.messages.length === 0 && !presentation.embedded
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const reasoningMode = useReasoningDisplayMode()
  const [sidePanelOpen, setSidePanelOpen] = useState(false)
  const [inspectedTurnId, setInspectedTurnId] = useState<string | null>(null)
  const [inspectedTarget, setInspectedTarget] = useState<{
    readonly turnId: string
    readonly toolId?: string
    readonly thoughtId?: string
    readonly seq: number
  } | null>(null)
  const [dismissedTurnId, setDismissedTurnId] = useState<string | null>(null)
  const [reasoningWidth, setReasoningWidth] = useState(readReasoningWidth)
  const rightDockActiveRef = useRef(false)
  const [drafts] = useState(() => new SubagentDrafts())
  const opener = useRef<HTMLElement | null>(null)
  const selected = props.messages.find(
    (message) => message.id === selectedId && message.kind === 'subagent',
  )
  const reasoningTurns = useMemo(
    () => extractReasoningTurns(timelineMessages, props.running),
    [timelineMessages, props.running],
  )
  const latestReasoningTurn = reasoningTurns.at(-1)
  const activeReasoningTurn =
    inspectedTurnId !== null
      ? (reasoningTurns.find((turn) => turn.turnId === inspectedTurnId) ?? latestReasoningTurn)
      : latestReasoningTurn
  const showReasoningSidePanel =
    !presentation.embedded &&
    !selected &&
    reasoningMode === 'side' &&
    sidePanelOpen &&
    Boolean(activeReasoningTurn)

  const updateReasoningWidth = useCallback((next: number): void => {
    setReasoningWidth(next)
    try {
      localStorage.setItem(REASONING_WIDTH_KEY, String(next))
    } catch {
      /* session fallback */
    }
  }, [])

  useEffect(() => {
    const onDockOpened = (): void => {
      rightDockActiveRef.current = true
      setSidePanelOpen(false)
    }
    const onDockClosed = (): void => {
      rightDockActiveRef.current = false
    }
    window.addEventListener('trylo:right-dock-opened', onDockOpened)
    window.addEventListener('trylo:right-dock-closed', onDockClosed)
    return () => {
      window.removeEventListener('trylo:right-dock-opened', onDockOpened)
      window.removeEventListener('trylo:right-dock-closed', onDockClosed)
    }
  }, [])

  useEffect(() => {
    if (reasoningMode !== 'side') setSidePanelOpen(false)
  }, [reasoningMode])

  useEffect(() => {
    if (presentation.embedded || selected || reasoningMode !== 'side') return
    if (
      props.running &&
      latestReasoningTurn?.active &&
      dismissedTurnId !== latestReasoningTurn.turnId &&
      !rightDockActiveRef.current
    ) {
      setInspectedTurnId(null)
      setSidePanelOpen(true)
    }
  }, [
    presentation.embedded,
    selected,
    reasoningMode,
    props.running,
    latestReasoningTurn?.active,
    latestReasoningTurn?.turnId,
    dismissedTurnId,
  ])

  const openReasoningInSide = useCallback(
    (
      turnId: string,
      switchMode: boolean,
      target?: { readonly toolId?: string; readonly thoughtId?: string; readonly stepId?: string },
    ): void => {
      if (switchMode) setReasoningDisplayMode('side')
      if (
        !switchMode &&
        !target &&
        sidePanelOpen &&
        !selected &&
        activeReasoningTurn?.turnId === turnId
      ) {
        setDismissedTurnId(turnId)
        setSidePanelOpen(false)
        return
      }
      setSelectedId(null)
      setDismissedTurnId(null)
      setInspectedTurnId(turnId)
      if (target?.toolId || target?.thoughtId) {
        setInspectedTarget((prev) => ({
          turnId,
          toolId: target.toolId,
          thoughtId: target.thoughtId,
          seq: (prev?.seq ?? 0) + 1,
        }))
      } else {
        setInspectedTarget(null)
      }
      setSidePanelOpen(true)
      rightDockActiveRef.current = false
      window.dispatchEvent(new CustomEvent('trylo:close-right-docks'))
    },
    [sidePanelOpen, selected, activeReasoningTurn?.turnId],
  )

  let latestUserIndex = -1
  props.messages.forEach((message, index) => {
    if (message.kind === 'text' && message.role === 'user') latestUserIndex = index
  })
  const selectedIsCurrent =
    props.messages.findIndex((message) => message.id === selectedId) > latestUserIndex
  const panelRef = useRef<HTMLDivElement>(null)
  const prevEmptyRef = useRef(isEmpty)
  const homeComposerTopRef = useRef<number | null>(null)

  useLayoutEffect(() => {
    const panel = panelRef.current
    if (!panel) return

    const captureHomeComposer = (): void => {
      const rect = panel.querySelector<HTMLElement>('.input-bar-wrapper')?.getBoundingClientRect()
      homeComposerTopRef.current = rect ? rect.top : null
    }

    if (isEmpty) {
      captureHomeComposer()
      prevEmptyRef.current = true
      window.addEventListener('resize', captureHomeComposer)
      return () => window.removeEventListener('resize', captureHomeComposer)
    }

    if (prevEmptyRef.current && !prefersReducedMotion()) {
      const fromTop = homeComposerTopRef.current
      const composer = panel.querySelector<HTMLElement>('.input-bar-wrapper')
      if (fromTop !== null && composer && typeof composer.animate === 'function') {
        const deltaY = fromTop - composer.getBoundingClientRect().top
        if (Math.abs(deltaY) >= 12) {
          const clampedY = Math.max(-360, Math.min(360, deltaY))
          composer.animate(
            [{ transform: `translateY(${clampedY}px)` }, { transform: 'translateY(0)' }],
            { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
          )
        }
      }
    }
    prevEmptyRef.current = false
    homeComposerTopRef.current = null
    return undefined
  }, [isEmpty])

  useEffect(() => {
    if (selectedId && !selected) setSelectedId(null)
  }, [selectedId, selected])
  useEffect(() => {
    if (!selectedId) opener.current?.focus()
  }, [selectedId])
  return (
    <AgentAvatarScope
      inherit={presentation.embedded}
      identities={props.messages.flatMap((message) =>
        message.kind === 'subagent' ? [message.taskId ?? message.subagentId ?? message.id] : [],
      )}
    >
      <div
        className="agent-conversation-layout"
        data-child-open={Boolean(selected) || showReasoningSidePanel}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && selectedId) {
            event.stopPropagation()
            setSelectedId(null)
          } else if (event.key === 'Escape' && showReasoningSidePanel) {
            event.stopPropagation()
            setDismissedTurnId(activeReasoningTurn?.turnId ?? null)
            setSidePanelOpen(false)
          }
        }}
      >
        <div ref={panelRef} className="chat-panel" data-empty={isEmpty}>
          {props.cornerSlot !== undefined && (
            <div className="chat-panel__corner">{props.cornerSlot}</div>
          )}
          {props.bannerSlot !== undefined && (
            <div className="chat-panel__banner">{props.bannerSlot}</div>
          )}
          {isEmpty ? (
            <div className="chat-panel__home">
              <div className="chat-panel__start">
                {props.emptyState}
                <ComposerLayoutContext.Provider value="start">
                  {props.composer}
                </ComposerLayoutContext.Provider>
              </div>
            </div>
          ) : embeddedTimeline !== undefined ? (
            embeddedTimeline
          ) : (
            <MessageList
              surface={props.surface}
              messages={timelineMessages}
              running={props.running}
              viewState={viewState}
              selectedSubagentId={selectedId}
              onSelectSubagent={(id) => {
                opener.current =
                  document.activeElement instanceof HTMLElement ? document.activeElement : null
                setSelectedId(id)
              }}
              editingMessageId={props.editingMessageId}
              onEditMessage={props.onEditMessage}
              onSaveEdit={props.onSaveEdit}
              onCancelEdit={props.onCancelEdit}
              artifactHost={props.artifactHost}
              onOpenArtifact={props.onOpenArtifact}
              workspacePath={props.workspacePath}
              onRespondApproval={props.onRespondApproval}
              onRespondInputRequest={props.onRespondInputRequest}
              onOpenApprovalPreview={props.onOpenApprovalPreview}
              onRunTaskSuggestion={props.onRunTaskSuggestion}
              onPromoteRuntimeArtifact={props.onPromoteRuntimeArtifact}
              onCognitionAnswer={props.onCognitionAnswer}
              onCognitionDismiss={props.onCognitionDismiss}
              onLearningImpactResolve={props.onLearningImpactResolve}
              reasoningDisplayMode={presentation.embedded ? 'inline' : reasoningMode}
              inspectedReasoningTurnId={
                showReasoningSidePanel ? (activeReasoningTurn?.turnId ?? null) : null
              }
              onInspectReasoning={(turnId, target) => openReasoningInSide(turnId, false, target)}
              onSwitchReasoningToSide={(turnId) => openReasoningInSide(turnId, true)}
            />
          )}
          {props.modeSlot !== undefined && <div className="chat-panel__mode">{props.modeSlot}</div>}
          {props.viewState === 'reconnecting' && (
            <div className="chat-panel__banner" role="status" aria-live="polite">
              <RuntimeNotice text={viewStateLabel(props.viewState)} />
            </div>
          )}
          {props.resultDockSlot}
          {!presentation.embedded && props.personTeamStatusBarSlot}
          {props.cognitionBadgeSlot}
          {props.learningReceiptSlot}
          {!isEmpty && (
            <>
              <ComposerInputRequests
                messages={props.messages}
                onRespond={props.onRespondInputRequest}
              />
              {props.composer}
            </>
          )}
        </div>
        {selected?.kind === 'subagent' && (
          <SubagentConversation
            key={selected.id}
            agent={selected}
            drafts={drafts}
            onClose={() => setSelectedId(null)}
            onSend={props.running && selectedIsCurrent ? props.onSubagentInput : undefined}
            onOpenArtifact={props.onOpenArtifact}
            artifactHost={props.artifactHost}
            workspacePath={props.workspacePath}
          />
        )}
        {showReasoningSidePanel && activeReasoningTurn && (
          <>
            <RailResizer
              side="right"
              width={reasoningWidth}
              min={280}
              max={720}
              onChange={updateReasoningWidth}
            />
            <ReasoningSidePanel
              turns={reasoningTurns}
              selectedTurnId={inspectedTurnId}
              focusedToolId={
                inspectedTarget?.turnId === activeReasoningTurn.turnId
                  ? (inspectedTarget.toolId ?? null)
                  : null
              }
              focusedThoughtId={
                inspectedTarget?.turnId === activeReasoningTurn.turnId
                  ? (inspectedTarget.thoughtId ?? null)
                  : null
              }
              focusSeq={inspectedTarget?.seq ?? 0}
              width={reasoningWidth}
              workspacePath={props.workspacePath}
              onOpenArtifact={props.onOpenArtifact}
              onSelectTurn={(turnId) => setInspectedTurnId(turnId)}
              onSwitchInline={() => {
                setReasoningDisplayMode('inline')
                setSidePanelOpen(false)
              }}
              onClose={() => {
                setDismissedTurnId(activeReasoningTurn.turnId)
                setSidePanelOpen(false)
              }}
            />
          </>
        )}
      </div>
    </AgentAvatarScope>
  )
}
