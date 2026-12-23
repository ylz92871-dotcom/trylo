import { createContext, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ToolPlatformState } from '../../tooling/use-tool-platform-state'
import { createSimulationClient } from '../../host-adapter/physical-simulation'
import type { ServicesClient } from '../../services-host/services-client'
import type { EmbodimentSeed } from '../embodiment/types'
import type { EmbodimentRerunOutcome, EmbodimentRerunPort } from '../embodiment/use-embodiment-session'
import type { ArmPreviewData } from './arm-preview-data'
import type { AssemblyRow } from './body-result-input'
import type { LocalExperiment } from './SimulationLauncher'
import type { ChainSeed } from './synthesis/types'
import type { EpisodeResult, Experiment } from './types'
import { simulationAvailability } from './simulation-availability'

const Panel = lazy(() => import('./SimulationDialog'))
const Chain = lazy(async () => ({ default: (await import('./synthesis/ChainPanel')).default }))
const Arm = lazy(async () => ({ default: (await import('./ArmPreview')).ArmPreview }))
const Assemblies = lazy(() => import('./AssemblyReview'))
const Studio = lazy(async () => ({ default: (await import('../embodiment/EmbodimentStudioPanel')).EmbodimentStudioPanel }))

type Request = { arm: ArmPreviewData } | { assemblies: AssemblyRow[] } | { initial?: Experiment; recorded?: EpisodeResult } | { synthesis: ChainSeed } | { embodiment: EmbodimentSeed }
export const PhysicalPreviewContext = createContext<((request: Request) => void) | null>(null)

interface Dock {
  scope: string
  previewKey: string | null
  visible: boolean
  blocked: boolean
  platform?: ToolPlatformState | null
  reveal: () => void
}

// A repeated click on the same result keeps its live panel. A different seed
// (another record, a new design or another published preview) must remount
// with its own read-only history, so it gets a new key instead of inheriting a
// live run. The embodiment identity is its published preview, not object
// identity: a caller may rebuild the same seed every render.
function sameTarget(previous: Request, next: Request): boolean {
  if ('embodiment' in previous && 'embodiment' in next) {
    return previous.embodiment.previewId === next.embodiment.previewId &&
      previous.embodiment.workspaceRoot === next.embodiment.workspaceRoot
  }
  return 'synthesis' in previous && 'synthesis' in next && previous.synthesis === next.synthesis
}

interface RerunAttempt {
  readonly client: ServicesClient
  requestId: string | null
  settled: boolean
  cancelSent: boolean
  finish: (outcome: EmbodimentRerunOutcome) => void
}

// Cancellation is best effort and reported once: the session's own state stays
// authoritative even when the host answers late or not at all.
function cancelAttempt(attempt: RerunAttempt, requestId: string): void {
  if (attempt.cancelSent) return
  attempt.cancelSent = true
  void attempt.client.request('tooling.embodimentCancelRerun', { requestId }).catch(() => undefined)
}

/**
 * The host recompute boundary of one preview workspace.
 *
 * A recompute is a long job: `tooling.embodimentRerun` answers with a request
 * handle and the outcome arrives later on `tooling.embodimentRerun`, so one
 * scoped client exists per attempt. It is stopped exactly once, when the
 * attempt settles or the caller aborts, and cancelling reaches the host's
 * `embodimentCancelRerun` for that request id. A second attempt cannot stop or
 * feed the first one.
 */
function createEmbodimentRerunPort(projectRoot: string): EmbodimentRerunPort {
  const attempts = new Map<string, RerunAttempt>()

  return {
    async run({ runId }, signal) {
      signal.throwIfAborted()
      const client = createSimulationClient()
      let settle: (outcome: EmbodimentRerunOutcome) => void = () => undefined
      const outcome = new Promise<EmbodimentRerunOutcome>(resolve => { settle = resolve })
      const attempt: RerunAttempt = { client, requestId: null, settled: false, cancelSent: false, finish: () => undefined }

      const finish = (result: EmbodimentRerunOutcome) => {
        if (attempt.settled) return
        attempt.settled = true
        if (attempts.get(runId) === attempt) attempts.delete(runId)
        settle(result)
      }
      attempt.finish = finish

      // The request id is only known once the host answered; earlier events
      // belong to other attempts and are discarded by the identity check.
      const off = client.onEvent('tooling.embodimentRerun', payload => {
        if (attempt.requestId === null || payload.requestId !== attempt.requestId) return
        if (payload.cancelled === true) {
          finish({ status: 'aborted', detail: '宿主已确认中止。' })
          return
        }
        if (payload.error !== undefined) {
          finish({ status: 'error', detail: `${payload.error}${payload.detail === undefined ? '' : '：' + payload.detail}` })
          return
        }
        finish({
          ...(payload.runId === undefined ? {} : { runId: payload.runId }),
          ...(payload.status === undefined ? {} : { status: payload.status }),
          ...(payload.reproduced === undefined ? {} : { reproduced: payload.reproduced }),
          ...(payload.contentIdMatch === undefined ? {} : { contentIdMatch: payload.contentIdMatch }),
          ...(payload.simTimeS === undefined ? {} : { simTimeS: payload.simTimeS }),
          ...(payload.frameCount === undefined ? {} : { frameCount: payload.frameCount }),
          ...(payload.durationMs === undefined ? {} : { durationMs: payload.durationMs }),
        })
      })

      const abort = () => {
        if (attempt.requestId !== null) cancelAttempt(attempt, attempt.requestId)
        attempt.finish({ status: 'aborted', detail: '已中止本次重跑。' })
      }

      attempts.set(runId, attempt)
      signal.addEventListener('abort', abort, { once: true })
      try {
        await client.start()
        signal.throwIfAborted()
        const handle = await client.request('tooling.embodimentRerun', { projectRoot, runId }, { timeoutMs: null })
        attempt.requestId = handle.requestId
        if (attempt.settled) cancelAttempt(attempt, handle.requestId)
        return await outcome
      } finally {
        signal.removeEventListener('abort', abort)
        off()
        attempt.settled = true
        if (attempts.get(runId) === attempt) attempts.delete(runId)
        await client.stop()
      }
    },

    cancel(runId) {
      const attempt = attempts.get(runId)
      if (attempt === undefined) return
      const requestId = attempt.requestId
      attempt.finish({ status: 'aborted', detail: '已中止本次重跑。' })
      if (requestId !== null) cancelAttempt(attempt, requestId)
    },
  }
}

// An explicit open can cover an existing file. Any newer file, diff, approval,
// conversation or mode supersedes the request, including pending calculations.
export function usePhysicalPreview(dock: Dock) {
  const [slot, setSlot] = useState<{ scope: string; file: string | null; key: number; request: Request; saved?: LocalExperiment }>()
  const lastManual = useRef<LocalExperiment>()
  const lastOpen = useRef<{ scope: string; file: string | null; request: Request; key: number }>()
  const current = useRef(dock)
  useLayoutEffect(() => {
    if (dock.scope !== current.current.scope) {
      lastManual.current = undefined
      lastOpen.current = undefined
    }
    current.current = dock
  })
  const [expanded, expand] = useState(false)
  const sequence = useRef(0)
  const active = slot && dock.visible && !dock.blocked && slot.scope === dock.scope &&
    slot.file === dock.previewKey ? slot : undefined

  useEffect(() => {
    if (slot && !active) { setSlot(undefined); expand(false) }
  }, [slot, active])

  // Keep the provider identity stable while the conversation streams. Retain
  // just one local run for the active scope, never a chat-derived experiment.
  const open = useCallback((request: Request) => {
    const { scope, previewKey, blocked, reveal } = current.current
    if (blocked) return
    const previous = lastOpen.current
    const keep = previous && previous.scope === scope && previous.file === previewKey &&
      sameTarget(previous.request, request)
    const key = keep ? previous.key : ++sequence.current
    lastOpen.current = { scope, file: previewKey, request, key }
    setSlot({ scope, file: previewKey, key, request, saved: lastManual.current })
    expand(false)
    reveal()
  }, [])
  const keep = useCallback((session: LocalExperiment) => { lastManual.current = session }, [])

  const request = active?.request
  // The recompute port belongs to the mounted preview's workspace; every
  // attempt still owns its own client, so rebuilding the port is harmless.
  const embodimentRoot = request && 'embodiment' in request ? request.embodiment.workspaceRoot : null
  const rerunPort = useMemo(
    () => (embodimentRoot === null ? null : createEmbodimentRerunPort(embodimentRoot)),
    [embodimentRoot],
  )
  // A repeat click still selects the Preview tab. Keep the same manual
  // experiment mounted while switching from the Files tab or a review.
  const manual = request && 'initial' in request && !request.initial
  const content = active && request ? (
    <Suspense key={manual ? 'manual' : active.key} fallback={<div className="preview__empty" role="status">正在准备预览…</div>}>
      {'arm' in request ? <Arm data={request.arm} /> :
        'assemblies' in request ? <Assemblies rows={request.assemblies} /> :
        'embodiment' in request ? <Studio seed={request.embodiment} rerunPort={rerunPort} /> :
        'synthesis' in request ? <Chain seed={request.synthesis} platform={dock.platform} /> :
        <Panel embedded session={request.initial ? { input: request.initial } : active.saved} recorded={request.recorded}
          onRemember={request.initial ? undefined : keep}
          unavailable={simulationAvailability(dock.platform, !!request.initial)}
          onCheck={dock.platform?.refresh} checking={dock.platform?.loading} />}
    </Suspense>
  ) : null

  return {
    open: dock.blocked ? null : open,
    inspection: content ? { content, onReturn: () => { setSlot(undefined); expand(false) } } : undefined,
    key: active ? 'physical:' + active.key : null,
    expanded: Boolean(active && expanded),
    toggleExpanded: () => expand(value => !value),
  }
}
