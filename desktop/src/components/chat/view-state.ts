// Trylo Desktop — ConversationRunViewState.
//
// v1.16.5+ (Code-Work workflow sync spec §5.3 / §8): the
// ONE visible run state that ProcessHeader, StreamingIndicator
// and the Composer all derive from. Components stop guessing
// from a mix of `running` and the last message — they consume
// this single projection.
//
// `deriveConversationRunViewState` is the only function that
// turns the raw capability inputs into the shared state
// language. It is pure: no React, no I/O.
//
// 2026-09-04 (CLI 单核): the workd ControlPlane inputs
// (`workStatus` / `workConnStatus` and the runtime_* cold-start
// states — the old 「执行端启动失败」 vocabulary) are retired
// with the daemon. Both surfaces run on the CLI supervisor, so
// the derivation only reads `running` / `error` / messages.

import type { ChatMessage } from './types'
import type { CodeRunRecoveryState } from '../../runtime/runtime-types'
import { motionPolicyFor } from './motion-policy'

/** The unified visible run state (spec §5.3). */
export type ConversationRunViewState =
  // user-turn states
  | 'idle'
  | 'preparing'
  | 'waiting_first_output'
  | 'waiting_model'
  | 'thinking'
  | 'tool_running'
  | 'finalizing'
  | 'awaiting_input'
  | 'reconnecting'
  | 'stopping'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface DeriveRunViewStateInput {
  readonly recoveryState?: CodeRunRecoveryState
  readonly messages: readonly ChatMessage[]
  /** True while a Code CLI run is in flight. */
  readonly running: boolean
  /** Code spawn error. */
  readonly error?: boolean
  /**
   * 用户已经要求停止，进程还在收尾（写终态、结算在飞的副作用）。
   *
   * 这段时间里说"执行中"是撒谎，说"已中断"也早了一步：它正在停。
   */
  readonly stopping?: boolean
}

/** The tail of the message stream that indicates the run is
 *  still producing output. Scans from the newest message: a
 *  still-running/pending tool wins (tool_running); otherwise
 *  a still-partial thinking card wins (thinking); a partial
 *  assistant text is the final response being produced
 *  (finalizing); an UNANSWERED approval / input request parks
 *  the run on the user (awaiting_input) — first hit from the
 *  newest message wins, so work that resumed after an approval
 *  (newer tool/thinking) correctly leaves the parked state.
 *  Nothing found → still waiting for the first meaningful output.
 *
 *  WHY the parked branch matters: without it an approval wait
 *  reads as waiting_first_output and the footer dots bounce
 *  "正在准备" while the agent is actually blocked on the user —
 *  training users to distrust the heartbeat. */
function activeRunState(messages: readonly ChatMessage[]): ConversationRunViewState {
  let fallback: ConversationRunViewState = 'waiting_first_output'
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m) continue
    if (m.kind === 'text' && m.role === 'user') break
    if (m.kind === 'notice' && m.runtimeState === 'reconnecting') return 'reconnecting'
    if (m.kind === 'notice' && m.runtimeState === 'waiting_model' && fallback === 'waiting_first_output') fallback = 'waiting_model'
    if (m.kind === 'tool') {
      if (m.status === 'running' || m.status === 'pending') return 'tool_running'
      if (fallback === 'waiting_first_output') fallback = 'waiting_model'
    } else if (m.kind === 'thinking') {
      if (m.partial) return 'thinking'
      if (fallback === 'waiting_first_output') fallback = 'waiting_model'
    } else if (m.kind === 'text' && m.role === 'assistant') {
      if (m.partial) return 'finalizing'
      if (fallback === 'waiting_first_output') fallback = 'finalizing'
    } else if (m.kind === 'approval') {
      if (m.status === 'pending') return 'awaiting_input'
    } else if (m.kind === 'input_request') {
      if (m.status === 'pending') return 'awaiting_input'
    }
  }
  return fallback
}

/** Single source of the visible run state (spec §5.3). */
export function deriveConversationRunViewState(
  input: DeriveRunViewStateInput,
): ConversationRunViewState {
  const { messages, running, error, recoveryState } = input
  // 停止优先于一切：用户已经按了停止，界面该说的是"正在停"，而不是继续描述
  // 停止之前那个状态。进程退出后这个标志会自己消失，回到正常的终态。
  if (input.stopping === true) return 'stopping'
  if (recoveryState?.kind === 'unavailable') return 'failed'
  if (recoveryState?.kind === 'reconnecting') return 'reconnecting'
  if (recoveryState?.kind === 'streaming') {
    const start = messages.findIndex(
      (message) =>
        message.kind === 'text' &&
        message.role === 'user' &&
        message.turnId === recoveryState.turnId,
    )
    if (start < 0) return 'reconnecting'
    const later = messages.findIndex(
      (message, index) =>
        index > start &&
        message.kind === 'text' &&
        message.role === 'user' &&
        message.steerState === undefined,
    )
    const state = activeRunState(messages.slice(start, later < 0 ? messages.length : later))
    return state === 'waiting_first_output' ? 'waiting_model' : state
  }

  // 1. Code spawn error → failed.
  if (error === true) return 'failed'

  // 2. Code run.
  if (running) {
    return messages.length === 0 ? 'preparing' : activeRunState(messages)
  }

  return 'idle'
}

/**
 * Round-3 P2 (状态栏三个口径混着用): the ONE wording for a view state.
 *
 * ProcessHeader said 思考中… while the footer said 正在思考 for the same
 * `thinking`, and `waiting_first_output` read as 正在执行… up top but
 * 正在准备 down below. Every surface renders this map and nothing else —
 * a new state must fail to compile here (exhaustive switch) rather than
 * invent a fourth wording somewhere. `waiting_first_output` is 正在准备…:
 * the run has produced nothing yet, so 正在执行… overclaims.
 */
export function viewStateLabel(state: ConversationRunViewState): string {
  switch (state) {
    case 'idle':
      return '已就绪'
    case 'preparing':
    case 'waiting_first_output':
      return '正在准备…'
    case 'waiting_model':
      return '等待模型响应…'
    case 'thinking':
      return '思考中…'
    case 'tool_running':
      return '正在执行…'
    case 'finalizing':
      return '正在收尾…'
    case 'awaiting_input':
      return '等待你的回复'
    case 'reconnecting':
      return '正在重新连接…'
    case 'stopping':
      return '正在停止…'
    case 'completed':
      return '已完成'
    case 'failed':
      return '失败'
    case 'cancelled':
      return '已停止'
  }
}

/** Header dot / status tone for a state: ready (green),
 *  running (amber pulse), error (red). */
export type ViewStateTone = 'ready' | 'running' | 'error'

export function viewStateTone(state: ConversationRunViewState): ViewStateTone {
  switch (state) {
    case 'idle':
    case 'completed':
    case 'awaiting_input':
      return 'ready'
    case 'failed':
    case 'cancelled':
      return 'error'
    default:
      return 'running'
  }
}

/** The footer is the primary for startup and thinking so a run always has a
 *  visible heartbeat at the newest point in the timeline. During tool_running
 *  the Tool loader takes over. Thin convenience over `motionPolicyFor` — the
 *  MotionPolicy (b2, spec §9.1) owns the table. */
export function viewStateShowsFooterDots(state: ConversationRunViewState): boolean {
  return motionPolicyFor(state).footerDots
}

/** Spec §7.2: the header dot pulses in every ACTIVE phase as the
 *  low-salience always-visible heartbeat (the timeline primaries
 *  can all scroll out of view). Terminal and parked states stay
 *  static. Thin convenience over `motionPolicyFor`. */
export function viewStateShowsHeaderPulse(state: ConversationRunViewState): boolean {
  return motionPolicyFor(state).headerPulse
}
