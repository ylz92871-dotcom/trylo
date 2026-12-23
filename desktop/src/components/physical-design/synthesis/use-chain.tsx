// Owns one synthesis run lifecycle. The seed is read-only history; a request
// is only sent from an explicit start. Superseded, cancelled or unmounted
// requests keep their identity and can never write a later result back.
import { useCallback, useLayoutEffect, useReducer, useRef } from 'react'
import { ChainInputError, runChain } from './client'
import { readChainInput } from './input'
import type { ChainInput, ChainResult, ChainRun, ChainSeed, ChainTrace } from './types'

export type ChainErrorKind = 'canceled' | 'unavailable' | 'input' | 'busy' | 'failed'

export type ChainError = {
  kind: ChainErrorKind
  message: string
  field?: string
  reason?: string
}

export interface ChainState {
  input: ChainInput
  run: ChainRun | null
  recorded: ChainResult | null
  busy: boolean
  error: ChainError | null
  active: number
  index: number
  start: (input: ChainInput) => Promise<void>
  cancel: () => void
  select: (active: number) => void
  seek: (index: number) => void
}

interface State {
  input: ChainInput
  run: ChainRun | null
  recorded: ChainResult | null
  busy: boolean
  error: ChainError | null
  active: number
  index: number
}

type Action =
  | { type: 'start', input: ChainInput }
  | { type: 'success', run: ChainRun }
  | { type: 'failure', error: ChainError }
  | { type: 'cancel' }
  | { type: 'select', active: number }
  | { type: 'seek', index: number }

function cloneInput(input: ChainInput): ChainInput {
  return {
    task: { ...input.task, start_mm: [...input.task.start_mm], target_mm: [...input.task.target_mm] },
    resources: {
      ...input.resources,
      base_mm: [...input.resources.base_mm],
      grip_forces_n: [...input.resources.grip_forces_n],
    },
    world: { ...input.world, offset_mm: [...input.world.offset_mm] },
  }
}

// The selected attempt is the conclusion only when the worker selected it.
// Otherwise the last attempt is the evidence a failed or unknown search leaves.
function evidenceIndex(result: ChainResult | null): number {
  if (!result?.attempts.length) return -1
  if (result.selected_id) {
    const selected = result.attempts.findIndex(attempt => attempt.id === result.selected_id)
    if (selected >= 0) return selected
  }
  return result.attempts.length - 1
}

function traceAt(state: State): ChainTrace | undefined {
  const result = state.run?.result ?? state.recorded
  const attempt = result?.attempts[state.active]
  return attempt ? state.run?.traces.find(trace => trace.id === attempt.id) : undefined
}

function initialState(seed: ChainSeed): State {
  return {
    input: cloneInput(seed.input),
    run: null,
    recorded: seed.recorded ?? null,
    busy: false,
    error: null,
    active: evidenceIndex(seed.recorded ?? null),
    index: 0,
  }
}

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case 'start':
      // A new submit replaces the previous body before the request leaves, so
      // a failure cannot leave the old winner on screen as the new conclusion.
      return { ...state, input: action.input, run: null, busy: true, error: null, active: -1, index: 0 }
    case 'success':
      return { ...state, run: action.run, busy: false, error: null,
        active: evidenceIndex(action.run.result), index: 0 }
    case 'failure':
      return { ...state, run: null, busy: false, error: action.error, active: -1, index: 0 }
    case 'cancel':
      return { ...state, busy: false, error: { kind: 'canceled', message: '已停止本次运行。' }, active: -1, index: 0 }
    case 'select': {
      const count = (state.run?.result ?? state.recorded)?.attempts.length ?? 0
      if (!Number.isInteger(action.active) || action.active < 0 || action.active >= count) return state
      return { ...state, active: action.active, index: 0 }
    }
    case 'seek': {
      const frames = traceAt(state)?.frames.length ?? 0
      const last = Math.max(0, frames - 1)
      const requested = Number.isFinite(action.index) ? Math.trunc(action.index) : 0
      return { ...state, index: Math.min(last, Math.max(0, requested)) }
    }
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === 'string' && error) return error
  return '仿真未能完成。'
}

function abortedError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError'
}

function failure(error: unknown): ChainError {
  if (error instanceof ChainInputError) {
    return { kind: 'input', message: `参数无效：${error.field}（${error.reason}）`, field: error.field, reason: error.reason }
  }
  const message = errorMessage(error)
  if (abortedError(error)) return { kind: 'canceled', message: '已停止本次运行。' }
  // These prefixes are the service boundary's stable failure vocabulary.
  if (/^runtime_unavailable\b/.test(message)) return { kind: 'unavailable', message }
  if (/^invalid_chain_input\b/.test(message)) return { kind: 'input', message }
  if (/^simulation_busy\b/.test(message)) return { kind: 'busy', message }
  if (/^simulation_cancelled\b/.test(message)) return { kind: 'canceled', message: '本次运行已取消。' }
  return { kind: 'failed', message }
}

// The request object is the latest-request identity: a reply is accepted only
// while this exact object is still the one stored in the hook.
interface ActiveRequest {
  controller: AbortController
}

export function useChain(seed: ChainSeed): ChainState {
  const [state, dispatch] = useReducer(reducer, seed, initialState)
  const inflight = useRef<ActiveRequest | null>(null)

  // Unmount cannot leave a live host request behind. The request identity is
  // cleared first so a late reply is discarded before React tears the view down.
  useLayoutEffect(() => () => {
    const request = inflight.current
    inflight.current = null
    request?.controller.abort()
  }, [])

  const start = useCallback(async (input: ChainInput) => {
    const previous = inflight.current
    inflight.current = null
    previous?.controller.abort()

    // The same parser as the form and the client: defaults become explicit and
    // an impossible desktop envelope is reported before a request is sent.
    const read = readChainInput(input, 'manual')
    if (!read.ok) {
      dispatch({ type: 'failure', error: {
        kind: 'input', message: `参数无效：${read.field}（${read.reason}）`, field: read.field, reason: read.reason,
      } })
      return
    }

    const controller = new AbortController()
    const request: ActiveRequest = { controller }
    inflight.current = request
    dispatch({ type: 'start', input: read.value })

    try {
      const run = await runChain(read.value, controller.signal)
      if (inflight.current !== request) return
      inflight.current = null
      dispatch({ type: 'success', run })
    } catch (error) {
      if (inflight.current !== request) return
      inflight.current = null
      dispatch({ type: 'failure', error: controller.signal.aborted
        ? { kind: 'canceled', message: '已停止本次运行。' }
        : failure(error) })
    }
  }, [])

  const cancel = useCallback(() => {
    const request = inflight.current
    if (!request) return
    inflight.current = null
    request.controller.abort()
    dispatch({ type: 'cancel' })
  }, [])

  const select = useCallback((activeAttempt: number) => {
    dispatch({ type: 'select', active: activeAttempt })
  }, [])

  const seek = useCallback((index: number) => {
    dispatch({ type: 'seek', index })
  }, [])

  return { ...state, start, cancel, select, seek }
}

