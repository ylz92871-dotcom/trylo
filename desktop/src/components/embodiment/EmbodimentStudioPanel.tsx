/**
 * Adaptive embodiment workbench.
 *
 * The panel composes the manifest's six view modalities into one of four
 * published layouts, and renders only what the layout currently shows: a
 * hidden tab never mounts its viewer. All view state comes from
 * `useEmbodimentSession`; this file owns presentation, keyboard focus and the
 * visible transport, never run loading, truth or recompute.
 *
 * ModelPreview and InteractiveWebPreview stay the Desktop-owned components
 * for CAD and custom pages. They receive workspace-relative paths resolved
 * against the seed root and never gain a second file reader here.
 */
import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from 'react'
import {
  ChevronLeft,
  ChevronRight,
  CircleStop,
  Columns2,
  Layers,
  Pause,
  Play,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestionMark,
  SquareStack,
  X,
} from 'lucide-react'
import type { ManifestBookmarkV1, ManifestLayoutV1, ViewModule } from './types'
import {
  runIdFromReceiptPath,
  useEmbodimentSession,
  type EmbodimentArtifactIo,
  type EmbodimentRerunPort,
  type EmbodimentSession,
  type ReceiptCheckState,
  type RunArtifacts,
} from './use-embodiment-session'
import type { EmbodimentSeed, UniversalSceneV1 } from './types'

const LazyUniversalScene = lazy(() =>
  import('./UniversalSceneViewer').then((module) => ({ default: module.UniversalSceneViewer })),
)
const LazyRenderedMedia = lazy(() =>
  import('./RenderedMediaViewer').then((module) => ({ default: module.RenderedMediaViewer })),
)
const LazyTelemetry = lazy(() =>
  import('./TelemetryLab').then((module) => ({ default: module.TelemetryLab })),
)
const LazyIteration = lazy(() =>
  import('./IterationDiff').then((module) => ({ default: module.IterationDiff })),
)
const LazyModelPreview = lazy(() =>
  import('../preview/ModelPreview').then((module) => ({ default: module.ModelPreview })),
)
const LazyInteractiveWeb = lazy(() =>
  import('../preview/InteractiveWebPreview').then((module) => ({
    default: module.InteractiveWebPreview,
  })),
)

const VIEW_KIND_LABEL: Record<ViewModule['kind'], string> = {
  'universal-3d': '通用三维',
  'rendered-media': '引擎渲染',
  'telemetry-lab': '遥测',
  'iteration-diff': '迭代谱系',
  'cad-model': 'CAD 资产',
  'custom-web': '自定义页面',
}

const LAYOUT_LABEL: Record<ManifestLayoutV1, string> = {
  single: '单舞台',
  'stage-plus-inspector': '舞台 + 检视',
  'split-compare': '分屏对比',
  tabs: '标签组合',
}

const VERDICT_LABEL = {
  pass: '物理实测通过',
  fail: '物理实测未通过',
  unknown: '无法判定',
} as const

type Tone = 'pass' | 'fail' | 'unknown' | 'pending' | 'none' | 'custom' | 'muted'

const RATE_OPTIONS = [0.25, 0.5, 1, 2, 4] as const

export interface EmbodimentStudioPanelProps {
  readonly seed: EmbodimentSeed
  /** Host file boundary. Omitted in production uses the Desktop preview IPC. */
  readonly artifactIo?: EmbodimentArtifactIo
  /** Host recompute boundary. Its absence is reported, never faked. */
  readonly rerunPort?: EmbodimentRerunPort | null
  readonly onClose?: () => void
  readonly className?: string
  readonly initialViewId?: string
  readonly now?: () => number
}

function workspacePath(workspaceRoot: string, relative: string): string {
  return `${workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '')}/${relative}`
}

function viewRunIds(view: ViewModule): string[] {
  if (view.kind === 'universal-3d' || view.kind === 'telemetry-lab') {
    return view.compareRunId === undefined ? [view.runId] : [view.runId, view.compareRunId]
  }
  if (view.kind === 'rendered-media') return [view.runId]
  if (view.kind === 'iteration-diff') return view.runIds
  if (view.kind === 'custom-web') return view.boundRunIds ?? []
  return []
}

/**
 * A manifest may name a camera the compiled scene does not contain. Passing the
 * unresolved request straight through makes UniversalSceneViewer hold a null
 * view (a blank stage), so the panel falls back to auto framing and keeps that
 * same truth on screen.
 */
function cameraForScene(
  view: Extract<ViewModule, { kind: 'universal-3d' }>,
  scene: UniversalSceneV1,
): Extract<ViewModule, { kind: 'universal-3d' }>['camera'] {
  const camera = view.camera
  if (camera === undefined || camera.mode !== 'named') return camera
  const name = camera.name?.trim()
  if (name === undefined || name === '') return { mode: 'auto' }
  return scene.cameras.some((entry) => entry.name === name) ? camera : { mode: 'auto' }
}

function defaultSecondary(
  views: readonly ViewModule[],
  activeViewId: string | null,
): string | null {
  const options = views.filter((view) => view.id !== activeViewId)
  const comparison = options.find(
    (view) =>
      (view.kind === 'telemetry-lab' || view.kind === 'universal-3d') &&
      view.compareRunId !== undefined,
  )
  const preferred = options.find(
    (view) => view.kind === 'telemetry-lab' || view.kind === 'universal-3d',
  )
  return (comparison ?? preferred ?? options[0])?.id ?? null
}

function runStateTone(state: ReceiptCheckState | 'unreadable' | 'pending'): Tone {
  if (state === 'verified') return 'pass'
  if (state === 'mismatch' || state === 'unreadable') return 'unknown'
  if (state === 'unavailable') return 'unknown'
  return 'pending'
}

function runTone(run: RunArtifacts | undefined): Tone {
  if (run === undefined) return 'pending'
  if (run.status === 'error') return 'unknown'
  if (run.status === 'loading') return 'pending'
  return runStateTone(run.verification.state)
}

function runEvidenceLabel(run: RunArtifacts | undefined): string {
  if (run === undefined || run.status === 'loading') return '回执待核验'
  if (run.status === 'error') return '运行不可读'
  if (run.receiptError !== undefined) return '回执不可读'
  if (run.verification.state === 'verified') return '回执摘要一致'
  if (run.verification.state === 'mismatch') return '回执摘要不一致'
  if (run.verification.state === 'unavailable') return '回执校验不可用'
  return '回执待核验'
}

function shortHash(value: string | undefined): string {
  return value === undefined ? '—' : `${value.slice(0, 12)}…${value.slice(-8)}`
}

function evidenceTone(state: ReceiptCheckState | 'unreadable' | 'pending'): Tone {
  if (state === 'verified') return 'pass'
  if (state === 'mismatch' || state === 'unreadable' || state === 'unavailable') return 'unknown'
  return 'pending'
}

function evidenceLabel(state: ReceiptCheckState | 'unreadable' | 'pending'): string {
  if (state === 'verified') return '摘要一致'
  if (state === 'mismatch') return '摘要不一致'
  if (state === 'unreadable') return '回执不可读'
  if (state === 'unavailable') return '校验不可用'
  return '待载入'
}

function bookmarkSeverity(bookmark: ManifestBookmarkV1): string {
  return bookmark.severity ?? 'info'
}

function nowLabel(seconds: number): string {
  return `${seconds.toFixed(2)} s`
}

function ViewError({ message, onRetry }: { message: string; onRetry: () => void }): ReactElement {
  return (
    <div className="embodiment-studio__state embodiment-studio__state--error" role="alert">
      <strong>无法打开该模态</strong>
      <span>{message}</span>
      <button type="button" className="embodiment-studio__quiet-button" onClick={onRetry}>
        重新读取
      </button>
    </div>
  )
}

function ViewPending({ label }: { label: string }): ReactElement {
  return (
    <div className="embodiment-studio__state" role="status">
      <span className="embodiment-studio__pending-dot" aria-hidden />
      <span>{label}</span>
    </div>
  )
}

/**
 * Presentation-only error boundary: a lazy viewer chunk or unexpected render
 * failure must not take the whole rail down, and retry remounts only this view.
 */
class ViewerBoundary extends Component<
  { children: ReactNode; label: string },
  { error: string | null }
> {
  override state: { error: string | null } = { error: null }

  static getDerivedStateFromError(error: unknown): { error: string } {
    return { error: error instanceof Error ? error.message : String(error) }
  }

  override render(): ReactNode {
    if (this.state.error !== null) {
      return (
        <ViewError
          message={`${this.props.label}渲染失败：${this.state.error}`}
          onRetry={() => this.setState({ error: null })}
        />
      )
    }
    return this.props.children
  }
}

export function EmbodimentStudioPanel({
  seed,
  artifactIo,
  rerunPort,
  onClose,
  className,
  initialViewId,
  now,
}: EmbodimentStudioPanelProps): ReactElement {
  const session = useEmbodimentSession(seed, {
    ...(artifactIo === undefined ? {} : { io: artifactIo }),
    ...(rerunPort === undefined ? {} : { rerun: rerunPort }),
    ...(now === undefined ? {} : { now }),
    ...(initialViewId === undefined ? {} : { initialViewId }),
  })
  const {
    manifest,
    manifestState,
    views,
    activeView,
    activeViewId,
    activeRunId,
    compareRunId,
    runs,
    frameIndex,
    frameCount,
    timeS,
    playing,
    playbackRate,
    rerunState,
    lastRerun,
    refreshingManifest,
    selectView,
    selectRun,
    setCompareRun,
    seekTimeS,
    stepFrames,
    setPlaying,
    togglePlaying,
    setPlaybackRate,
    openEvidence,
    frameForRun,
    ensureRun,
    retryRun,
    ensureAllRuns,
    rerun,
    cancelRerun,
    reloadManifest,
  } = session

  const [inspectorOpen, setInspectorOpen] = useState<ReadonlySet<string>>(() => {
    const first = views.find((view) => view.id !== manifest?.primaryViewId)
    return new Set(first === undefined ? [] : [first.id])
  })
  const [secondaryViewId, setSecondaryViewId] = useState<string | null>(() =>
    defaultSecondary(views, activeViewId),
  )
  const [webFallback, setWebFallback] = useState<ReadonlySet<string>>(new Set())
  const [viewerStatus, setViewerStatus] = useState<Record<string, string>>({})
  const panelRef = useRef<HTMLDivElement | null>(null)
  const restoreFocusRef = useRef(false)
  const tabRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const secondaryView = useMemo(
    () => views.find((view) => view.id === secondaryViewId) ?? null,
    [views, secondaryViewId],
  )
  const inspectorViews = useMemo(
    () => views.filter((view) => view.id !== activeViewId),
    [views, activeViewId],
  )

  const layout: ManifestLayoutV1 = manifest?.layout ?? 'single'
  const mountedViews = useMemo(() => {
    if (activeView === null) return []
    if (layout === 'split-compare') {
      return secondaryView === null || secondaryView.id === activeView.id
        ? [activeView]
        : [activeView, secondaryView]
    }
    if (layout === 'stage-plus-inspector') {
      return [activeView, ...inspectorViews.filter((view) => inspectorOpen.has(view.id))]
    }
    return [activeView]
  }, [activeView, inspectorOpen, inspectorViews, layout, secondaryView])

  useEffect(() => {
    for (const view of mountedViews) {
      for (const runId of viewRunIds(view)) ensureRun(runId)
    }
  }, [mountedViews, ensureRun])

  useEffect(() => {
    if (views.length < 2) {
      setSecondaryViewId(null)
      return
    }
    if (
      secondaryViewId === null ||
      secondaryViewId === activeViewId ||
      !views.some((view) => view.id === secondaryViewId)
    ) {
      setSecondaryViewId(defaultSecondary(views, activeViewId))
    }
  }, [views, activeViewId, secondaryViewId])

  // Do not strand keyboard focus on a view that unmounted after an internal
  // action (e.g. a page falling back or an inspector promotion). Tab activation
  // already leaves focus on the tab, so only move focus when it was lost.
  useEffect(() => {
    if (!restoreFocusRef.current) return
    restoreFocusRef.current = false
    const current = document.activeElement
    if (current instanceof HTMLElement && current.getAttribute('role') === 'tab') return
    const heading = panelRef.current?.querySelector<HTMLElement>('[data-view-heading]')
    heading?.focus()
  }, [activeViewId])

  const requestView = useCallback(
    (viewId: string) => {
      restoreFocusRef.current = true
      selectView(viewId)
    },
    [selectView],
  )

  const requestFallback = useCallback(
    (fromViewId: string) => {
      const alternative = views.find(
        (view) =>
          view.id !== fromViewId &&
          (view.kind === 'universal-3d' ||
            view.kind === 'rendered-media' ||
            view.kind === 'cad-model'),
      )
      if (alternative !== undefined) {
        requestView(alternative.id)
        return
      }
      setWebFallback((current) => new Set(current).add(fromViewId))
    },
    [requestView, views],
  )

  const jumpBookmark = useCallback(
    (direction: -1 | 1) => {
      const bookmarks = manifest?.bookmarks ?? []
      if (bookmarks.length === 0) return
      const sorted = [...bookmarks].sort((left, right) => left.tS - right.tS)
      const target =
        direction > 0
          ? sorted.find((bookmark) => bookmark.tS > timeS + 0.001)
          : [...sorted].reverse().find((bookmark) => bookmark.tS < timeS - 0.001)
      if (target !== undefined) seekTimeS(target.tS)
    },
    [manifest?.bookmarks, seekTimeS, timeS],
  )

  const onTabKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
      let next: number | null = null
      if (event.key === 'ArrowRight') next = (index + 1) % views.length
      else if (event.key === 'ArrowLeft') next = (index - 1 + views.length) % views.length
      else if (event.key === 'Home') next = 0
      else if (event.key === 'End') next = views.length - 1
      if (next === null) return
      event.preventDefault()
      const view = views[next]
      if (view === undefined) return
      requestView(view.id)
      tabRefs.current.get(view.id)?.focus()
    },
    [requestView, views],
  )

  const receiptRows = useMemo(() => {
    if (manifest === null) return []
    return manifest.truthBadge.receiptPaths.map((path) => {
      const runId = runIdFromReceiptPath(path)
      const run = runId === null ? undefined : runs[runId]
      const state: ReceiptCheckState | 'unreadable' | 'pending' =
        run === undefined || run.status === 'loading'
          ? 'pending'
          : run.receiptError !== undefined
            ? 'unreadable'
            : run.status === 'error'
              ? 'unreadable'
              : run.verification.state
      return {
        path,
        runId,
        state,
        hash: run?.verification.receiptSha256 ?? run?.receipt?.receiptSha256,
        declared: run?.verification.receiptSha256 === undefined,
      }
    })
  }, [manifest, runs])

  const truth = useMemo(() => {
    if (manifest === null) {
      return { tone: 'muted' as Tone, label: '清单不可用', detail: '无法读取发布清单。' }
    }
    const badge = manifest.truthBadge
    if (!badge.hasSimulatedEvidence) {
      return {
        tone: 'none' as Tone,
        label: '无物理实测证据',
        detail: '本次预览只包含未接入物理引擎的资产或页面。',
      }
    }
    const verified = receiptRows.filter((row) => row.state === 'verified').length
    const mismatched = receiptRows.some((row) => row.state === 'mismatch')
    const unreadable = receiptRows.some(
      (row) => row.state === 'unreadable' || row.state === 'unavailable',
    )
    const verdict = badge.verdict
    if (mismatched) {
      return {
        tone: 'unknown' as Tone,
        label: '无法判定',
        detail: '至少一个回执登记的摘要与已加载文件不一致，不能采信判定。',
      }
    }
    if (verdict === undefined) {
      return { tone: 'unknown' as Tone, label: '无法判定', detail: '服务未给出判定。' }
    }
    if (verified > 0) {
      return {
        tone: verdict as Tone,
        label: VERDICT_LABEL[verdict],
        detail: `已核验 ${verified}/${receiptRows.length} 个回执的摘要；其余回执在对应视图打开时核验。`,
      }
    }
    if (unreadable) {
      return {
        tone: 'unknown' as Tone,
        label: '无法判定',
        detail: '回执不可读或本窗口无法计算摘要。',
      }
    }
    return {
      tone: 'pending' as Tone,
      label: '正在核验物理实测回执',
      detail: '回执按视图打开顺序按需读取。',
    }
  }, [manifest, receiptRows])

  const renderSurface = (view: ViewModule): ReactElement => {
    const badge =
      view.kind === 'custom-web'
        ? { title: '自定义交互视图（非物理引擎实测）', tone: 'custom' as Tone }
        : view.kind === 'cad-model'
          ? { title: '静态 CAD 资产（非物理仿真）', tone: 'muted' as Tone }
          : view.kind === 'iteration-diff'
            ? { title: '记录谱系（只读回执）', tone: 'muted' as Tone }
            : { title: runEvidenceLabel(runs[view.runId]), tone: runTone(runs[view.runId]) }
    const run =
      view.kind === 'universal-3d' ||
      view.kind === 'rendered-media' ||
      view.kind === 'telemetry-lab'
        ? runs[view.runId]
        : undefined
    const compare =
      view.kind === 'universal-3d' || view.kind === 'telemetry-lab'
        ? view.compareRunId === undefined
          ? undefined
          : runs[view.compareRunId]
        : undefined

    const body = (): ReactNode => {
      if (view.kind === 'universal-3d') {
        if (run === undefined || run.status === 'loading')
          return <ViewPending label={`正在读取 ${view.runId} 场景与回放…`} />
        if (run.status === 'error' || run.scene === undefined) {
          return (
            <ViewError
              message={run.errorMessage ?? '场景文件不可读'}
              onRetry={() => retryRun(view.runId)}
            />
          )
        }
        return (
          <ViewerBoundary label="通用三维视图">
            <Suspense fallback={<ViewPending label="正在加载三维渲染器…" />}>
              <LazyUniversalScene
                scene={run.scene}
                replay={run.replay ?? null}
                compareReplay={compare?.replay ?? null}
                meshBuffer={run.meshBuffer ?? null}
                frameIndex={frameForRun(view.runId)}
                camera={cameraForScene(view, run.scene)}
                overlays={view.overlays}
                trailTargets={view.trailTargets}
                label={view.title}
                onStatusChange={(status) => {
                  setViewerStatus((current) => ({ ...current, [view.id]: status.mode }))
                }}
              />
            </Suspense>
          </ViewerBoundary>
        )
      }
      if (view.kind === 'rendered-media') {
        if (run === undefined || run.status === 'loading')
          return <ViewPending label={`正在读取 ${view.runId} 引擎渲染…`} />
        if (run.status === 'error') {
          return (
            <ViewError
              message={run.errorMessage ?? '运行不可读'}
              onRetry={() => retryRun(view.runId)}
            />
          )
        }
        return (
          <ViewerBoundary label="引擎渲染视图">
            <Suspense fallback={<ViewPending label="正在加载媒体查看器…" />}>
              <LazyRenderedMedia
                view={view}
                workspaceRoot={seed.workspaceRoot}
                currentTimeS={timeS}
                playing={playing}
                playbackRate={playbackRate}
                onSeekTime={seekTimeS}
                onPlaybackChange={setPlaying}
              />
            </Suspense>
          </ViewerBoundary>
        )
      }
      if (view.kind === 'telemetry-lab') {
        if (run === undefined || run.status === 'loading')
          return <ViewPending label={`正在读取 ${view.runId} 遥测…`} />
        if (run.status === 'error') {
          return (
            <ViewError
              message={run.errorMessage ?? '遥测数据不可读'}
              onRetry={() => retryRun(view.runId)}
            />
          )
        }
        const replay = run.replay ?? null
        return (
          <ViewerBoundary label="遥测视图">
            <Suspense fallback={<ViewPending label="正在加载遥测画布…" />}>
              <LazyTelemetry
                view={view}
                replay={replay}
                compareReplay={compare?.replay ?? null}
                frameIndex={frameForRun(view.runId)}
                onSeek={(index) => {
                  if (replay !== null)
                    seekTimeS(replay.timeAt(Math.min(index, replay.frameCount - 1)))
                }}
                bookmarks={manifest?.bookmarks}
                status={run.replayError === undefined ? 'ready' : 'error'}
                statusMessage={run.replayError}
              />
            </Suspense>
          </ViewerBoundary>
        )
      }
      if (view.kind === 'iteration-diff') {
        return (
          <ViewerBoundary label="迭代谱系">
            <Suspense fallback={<ViewPending label="正在加载迭代谱系…" />}>
              <LazyIteration
                view={view}
                activeRunId={activeRunId ?? view.runIds[0] ?? ''}
                compareRunId={compareRunId ?? undefined}
                onSelectRun={selectRun}
                onCompareRun={(runId) => setCompareRun(runId)}
                eventsByRun={Object.fromEntries(
                  Object.entries(runs).map(([runId, artifact]) => [
                    runId,
                    artifact.replay?.events ?? [],
                  ]),
                )}
                onOpenEvidence={openEvidence}
              />
            </Suspense>
          </ViewerBoundary>
        )
      }
      if (view.kind === 'cad-model') {
        return (
          <ViewerBoundary label="CAD 资产">
            <Suspense fallback={<ViewPending label="正在加载 CAD 查看器…" />}>
              <LazyModelPreview
                path={workspacePath(seed.workspaceRoot, view.path)}
                allowedRoot={seed.workspaceRoot}
              />
            </Suspense>
          </ViewerBoundary>
        )
      }
      if (webFallback.has(view.id)) {
        return (
          <div className="embodiment-studio__state" role="status">
            <strong>静态预览不可用</strong>
            <span>该自定义页面无法打开，且当前清单没有可替代的内置模态。</span>
          </div>
        )
      }
      return (
        <ViewerBoundary label="自定义页面">
          <div className="embodiment-studio__custom-note">
            <ShieldAlert size={14} aria-hidden />
            <span>此页面由项目自带 HTML 驱动，不是物理引擎实测。</span>
            {view.boundRunIds !== undefined && view.boundRunIds.length > 0 && (
              <span className="embodiment-studio__muted">
                关联只读运行：{view.boundRunIds.join('、')}
              </span>
            )}
          </div>
          <Suspense fallback={<ViewPending label="正在打开自定义页面…" />}>
            <LazyInteractiveWeb
              path={workspacePath(seed.workspaceRoot, view.entryHtmlPath)}
              allowedRoot={seed.workspaceRoot}
              onStatic={() => requestFallback(view.id)}
            />
          </Suspense>
        </ViewerBoundary>
      )
    }

    return (
      <section
        key={view.id}
        id={`embodiment-panel-${view.id}`}
        className="embodiment-studio__surface"
        role={layout === 'tabs' ? 'tabpanel' : undefined}
        aria-labelledby={layout === 'tabs' ? `embodiment-tab-${view.id}` : undefined}
        data-view-id={view.id}
      >
        <header className="embodiment-studio__surface-head">
          <div className="embodiment-studio__surface-title">
            <h3 data-view-heading tabIndex={-1}>
              {view.title}
            </h3>
            <span className="embodiment-studio__kind">{VIEW_KIND_LABEL[view.kind]}</span>
          </div>
          <div className="embodiment-studio__surface-badges">
            {'runId' in view && viewerStatus[view.id] !== undefined && (
              <span className="embodiment-studio__micro" data-tone="muted">
                {viewerStatus[view.id] === 'webgl' ? 'WebGL' : '二维回退'}
              </span>
            )}
            <span className="embodiment-studio__badge" data-tone={badge.tone}>
              {badge.title}
            </span>
          </div>
        </header>
        <div className="embodiment-studio__surface-body">{body()}</div>
      </section>
    )
  }

  const stage = activeView === null ? null : renderSurface(activeView)
  const secondaryStage = secondaryView === null ? null : renderSurface(secondaryView)

  if (manifest === null || activeView === null) {
    return (
      <div
        ref={panelRef}
        className={`embodiment-studio ${className ?? ''}`.trim()}
        data-layout="single"
      >
        <div className="embodiment-studio__empty" role="alert">
          <strong>无法载入仿真预览</strong>
          <span>
            {manifestState.errorCode ?? 'manifest_unavailable'}：
            {manifestState.errorMessage ?? '发布清单不可用'}
          </span>
          <button
            type="button"
            className="embodiment-studio__quiet-button"
            onClick={() => void reloadManifest()}
          >
            重新读取发布清单
          </button>
        </div>
      </div>
    )
  }

  const showCustom = manifest.truthBadge.hasCustomArtifacts
  const activeLastRerun = lastRerun?.runId === activeRunId ? lastRerun : null
  const activeRun = activeRunId === null ? undefined : runs[activeRunId]
  const rerunUnavailable = rerunPort === undefined || rerunPort === null

  return (
    <div
      ref={panelRef}
      className={`embodiment-studio ${className ?? ''}`.trim()}
      data-layout={layout}
      data-view={activeView.kind}
    >
      <header className="embodiment-studio__header">
        <div className="embodiment-studio__identity">
          <span className="embodiment-studio__eyebrow">
            {manifest.domainTag ?? '通用具身预览'} · {LAYOUT_LABEL[layout]}
          </span>
          <h2 className="embodiment-studio__title">{manifest.title}</h2>
          <p className="embodiment-studio__subtitle">
            {manifest.subtitle ?? `${views.length} 个模态 · ${manifest.previewId}`}
          </p>
          {refreshingManifest && (
            <span className="embodiment-studio__sync" role="status">
              正在同步发布清单…
            </span>
          )}
          {manifestState.notice !== undefined && (
            <p className="embodiment-studio__notice" role="status">
              {manifestState.notice}
            </p>
          )}
        </div>
        <div className="embodiment-studio__header-actions">
          <span
            className="embodiment-studio__badge embodiment-studio__badge--truth"
            data-tone={truth.tone}
            role="status"
            title={truth.detail}
          >
            {truth.tone === 'pass' && <ShieldCheck size={15} aria-hidden />}
            {truth.tone === 'fail' && <ShieldAlert size={15} aria-hidden />}
            {(truth.tone === 'unknown' || truth.tone === 'pending' || truth.tone === 'none') && (
              <ShieldQuestionMark size={15} aria-hidden />
            )}
            {truth.label}
          </span>
          {showCustom && (
            <span className="embodiment-studio__badge" data-tone="custom">
              <ShieldAlert size={15} aria-hidden />
              自定义交互视图（非物理引擎实测）
            </span>
          )}
          {onClose !== undefined && (
            <button
              type="button"
              className="embodiment-studio__icon-button"
              aria-label="关闭仿真预览"
              onClick={onClose}
            >
              <X size={17} aria-hidden />
            </button>
          )}
        </div>
      </header>

      {receiptRows.length > 0 && (
        <details className="embodiment-studio__evidence">
          <summary>
            回执核验 {receiptRows.filter((row) => row.state === 'verified').length}/
            {receiptRows.length} · SHA-256 可查
          </summary>
          <div className="embodiment-studio__evidence-body">
            <p className="embodiment-studio__muted">
              回执摘要在本窗口按已加载文件重新计算；回执自校验由服务端封存，界面不替代它。
            </p>
            <ul>
              {receiptRows.map((row) => (
                <li key={row.path} data-tone={evidenceTone(row.state)}>
                  <span className="embodiment-studio__evidence-path">{row.runId ?? row.path}</span>
                  <code title={row.hash}>{shortHash(row.hash)}</code>
                  <span className="embodiment-studio__evidence-state">
                    {evidenceLabel(row.state)}
                    {row.declared && row.hash !== undefined ? '（回执自述）' : ''}
                  </span>
                </li>
              ))}
            </ul>
            <button
              type="button"
              className="embodiment-studio__quiet-button"
              onClick={ensureAllRuns}
            >
              核验全部回执
            </button>
          </div>
        </details>
      )}

      <div className="embodiment-studio__body">
        {layout === 'tabs' && (
          <div className="embodiment-studio__tabs" role="tablist" aria-label="仿真视图">
            {views.map((view, index) => (
              <button
                key={view.id}
                ref={(node) => {
                  if (node === null) tabRefs.current.delete(view.id)
                  else tabRefs.current.set(view.id, node)
                }}
                id={`embodiment-tab-${view.id}`}
                type="button"
                role="tab"
                aria-selected={view.id === activeViewId}
                aria-controls={`embodiment-panel-${view.id}`}
                tabIndex={view.id === activeViewId ? 0 : -1}
                className="embodiment-studio__tab"
                onClick={() => requestView(view.id)}
                onKeyDown={(event) => onTabKeyDown(event, index)}
              >
                {view.title}
                {'runId' in view && runs[view.runId]?.verification.state === 'mismatch' && (
                  <ShieldAlert size={13} aria-label="回执摘要不一致" />
                )}
              </button>
            ))}
          </div>
        )}

        {layout === 'single' && views.length > 1 && (
          <div className="embodiment-studio__switcher" role="group" aria-label="切换视图">
            {views.map((view) => (
              <button
                key={view.id}
                type="button"
                className="embodiment-studio__chip"
                aria-pressed={view.id === activeViewId}
                onClick={() => requestView(view.id)}
              >
                {view.title}
              </button>
            ))}
          </div>
        )}

        {layout === 'tabs' && (
          <div className="embodiment-studio__stage embodiment-studio__stage--single">{stage}</div>
        )}

        {layout === 'single' && stage !== null && (
          <div className="embodiment-studio__stage">{stage}</div>
        )}

        {layout === 'split-compare' && (
          <>
            <div className="embodiment-studio__split-head">
              <Columns2 size={15} aria-hidden />
              <span>并排比较</span>
              <label className="embodiment-studio__secondary">
                副视图
                <select
                  aria-label="对比副视图"
                  value={secondaryView?.id ?? ''}
                  onChange={(event) =>
                    setSecondaryViewId(event.target.value === '' ? null : event.target.value)
                  }
                >
                  {views
                    .filter((view) => view.id !== activeViewId)
                    .map((view) => (
                      <option key={view.id} value={view.id}>
                        {view.title}
                      </option>
                    ))}
                </select>
              </label>
            </div>
            <div className="embodiment-studio__split">
              <div className="embodiment-studio__pane">{stage}</div>
              <div className="embodiment-studio__pane">
                {secondaryStage ?? (
                  <div className="embodiment-studio__state" role="status">
                    清单只有一个视图，暂无可对比的副视图。
                  </div>
                )}
              </div>
            </div>
          </>
        )}

        {layout === 'stage-plus-inspector' && (
          <div className="embodiment-studio__stage-plus">
            <div className="embodiment-studio__stage">{stage}</div>
            <aside className="embodiment-studio__inspector" aria-label="其余视图">
              <div className="embodiment-studio__inspector-head">
                <Layers size={15} aria-hidden />
                <span>检视 {inspectorViews.length}</span>
              </div>
              {inspectorViews.length === 0 && (
                <p className="embodiment-studio__muted">清单只有一个视图。</p>
              )}
              {inspectorViews.map((view) => (
                <div className="embodiment-studio__inspector-section" key={view.id}>
                  <details
                    open={inspectorOpen.has(view.id)}
                    onToggle={(event) => {
                      const open = event.currentTarget.open
                      setInspectorOpen((current) => {
                        const next = new Set(current)
                        if (open) next.add(view.id)
                        else next.delete(view.id)
                        return next
                      })
                    }}
                  >
                    <summary>
                      <span>{view.title}</span>
                      <span className="embodiment-studio__kind">{VIEW_KIND_LABEL[view.kind]}</span>
                    </summary>
                    {inspectorOpen.has(view.id) && (
                      <div className="embodiment-studio__inspector-body">{renderSurface(view)}</div>
                    )}
                  </details>
                  <button
                    type="button"
                    className="embodiment-studio__quiet-button embodiment-studio__promote"
                    onClick={() => requestView(view.id)}
                  >
                    设为舞台
                  </button>
                </div>
              ))}
            </aside>
          </div>
        )}
      </div>

      <footer className="embodiment-studio__transport" aria-label="统一时钟与重跑">
        <div className="embodiment-studio__transport-main">
          <button
            type="button"
            className="embodiment-studio__play"
            aria-label={playing ? '暂停统一时钟' : '播放统一时钟'}
            disabled={frameCount === 0}
            onClick={togglePlaying}
          >
            {playing ? <Pause size={17} aria-hidden /> : <Play size={17} aria-hidden />}
          </button>
          <button
            type="button"
            className="embodiment-studio__icon-button"
            aria-label="上一书签"
            disabled={(manifest.bookmarks?.length ?? 0) === 0}
            onClick={() => jumpBookmark(-1)}
          >
            <ChevronLeft size={16} aria-hidden />
          </button>
          <button
            type="button"
            className="embodiment-studio__icon-button"
            aria-label="下一书签"
            disabled={(manifest.bookmarks?.length ?? 0) === 0}
            onClick={() => jumpBookmark(1)}
          >
            <ChevronRight size={16} aria-hidden />
          </button>
          <input
            className="embodiment-studio__timeline"
            type="range"
            min={0}
            max={Math.max(frameCount - 1, 0)}
            step={1}
            value={frameIndex}
            disabled={frameCount === 0}
            aria-label="统一帧游标"
            aria-valuetext={`第 ${frameIndex + 1} / ${frameCount} 帧，${nowLabel(timeS)}`}
            onChange={(event) => stepFrames(Number(event.target.value) - frameIndex)}
          />
          <output className="embodiment-studio__clock">
            {frameCount === 0 ? '无回放' : `${frameIndex + 1}/${frameCount} · ${nowLabel(timeS)}`}
          </output>
          <label className="embodiment-studio__rate">
            倍速
            <select
              aria-label="回放倍速"
              value={playbackRate}
              disabled={frameCount === 0}
              onChange={(event) => setPlaybackRate(Number(event.target.value))}
            >
              {RATE_OPTIONS.map((rate) => (
                <option key={rate} value={rate}>
                  {rate}×
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="embodiment-studio__bookmarks" role="group" aria-label="书签">
          {(manifest.bookmarks ?? []).length === 0 && (
            <span className="embodiment-studio__muted">没有已登记书签</span>
          )}
          {(manifest.bookmarks ?? []).map((bookmark, index) => (
            <button
              key={`${bookmark.label}-${index}`}
              type="button"
              className="embodiment-studio__bookmark"
              data-severity={bookmarkSeverity(bookmark)}
              title={`${bookmark.label} · ${nowLabel(bookmark.tS)}${bookmark.note === undefined ? '' : ` · ${bookmark.note}`}`}
              onClick={() => seekTimeS(bookmark.tS)}
            >
              <span className="embodiment-studio__bookmark-dot" aria-hidden />
              {bookmark.label}
              <span className="embodiment-studio__bookmark-time">{nowLabel(bookmark.tS)}</span>
            </button>
          ))}
        </div>

        <div className="embodiment-studio__rerun">
          <span className="embodiment-studio__origin" data-origin="recorded">
            <SquareStack size={13} aria-hidden />
            历史产物 · 只读
          </span>
          {activeRun?.verification.state === 'verified' && (
            <span className="embodiment-studio__micro" data-tone="pass">
              摘要已核验
            </span>
          )}
          {activeRun?.verification.state === 'mismatch' && (
            <span className="embodiment-studio__micro" data-tone="unknown">
              摘要不一致
            </span>
          )}
          <button
            type="button"
            className="embodiment-studio__rerun-button"
            disabled={
              rerunUnavailable ||
              rerunState.status === 'running' ||
              activeRunId === null ||
              activeRun?.receipt === undefined
            }
            title={
              rerunUnavailable
                ? '当前会话未接入重跑执行器。'
                : '按原世界与控制器重跑，并核对复现结果。'
            }
            onClick={() => void rerun()}
          >
            <RotateCcw size={15} aria-hidden />
            按原世界与控制器重跑复验
          </button>
          {rerunState.status === 'running' && (
            <span className="embodiment-studio__rerun-status" role="status" data-state="running">
              正在重跑 {rerunState.runId}…
              <button
                type="button"
                className="embodiment-studio__quiet-button"
                onClick={cancelRerun}
              >
                <CircleStop size={14} aria-hidden />
                中止
              </button>
            </span>
          )}
          {rerunState.status === 'canceled' && (
            <span className="embodiment-studio__rerun-status" role="status" data-state="canceled">
              {rerunState.message ?? '已中止本次重跑。'}
            </span>
          )}
          {rerunState.status === 'error' && (
            <span className="embodiment-studio__rerun-status" role="alert" data-state="error">
              重跑失败：{rerunState.message}
            </span>
          )}
          {rerunState.status === 'idle' && activeLastRerun !== null && (
            <span
              className="embodiment-studio__rerun-status"
              role="status"
              data-state="completed"
              data-reproduced={
                activeLastRerun.outcome.reproduced === undefined
                  ? 'unknown'
                  : String(activeLastRerun.outcome.reproduced)
              }
            >
              本次重跑：
              {activeLastRerun.outcome.reproduced === true
                ? '复现一致'
                : activeLastRerun.outcome.reproduced === false
                  ? '未复现一致'
                  : activeLastRerun.outcome.status === 'diverged'
                    ? '发生偏离'
                    : '已完成（未提供复现比对）'}
              {activeLastRerun.outcome.runId === undefined
                ? ''
                : ` · 新运行 ${activeLastRerun.outcome.runId}`}
              <span className="embodiment-studio__muted">（不替换历史回执）</span>
            </span>
          )}
          {rerunUnavailable && activeRunId !== null && (
            <span className="embodiment-studio__muted">重跑执行器未接入本窗口。</span>
          )}
        </div>
      </footer>
    </div>
  )
}

export type { EmbodimentSession }
