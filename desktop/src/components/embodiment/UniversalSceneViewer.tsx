/**
 * Controlled universal 3D view for one embodiment run.
 *
 * The parent owns the clock: this component renders the frame it is given and
 * never advances time itself. Orbit state lives here because it is a view
 * concern; frame, overlay intent and camera request come from props so the
 * shared `useEmbodimentSession` can drive every modality from one cursor.
 *
 * Three.js loads lazily: the component imports the renderer module on demand,
 * keeping the WebGL chunk out of the conversation bundle. When WebGL2 is
 * missing, the context is lost, or the module fails to load, the same view is
 * reprojected to 2D or replaced by engine-rendered fallback media — never a
 * blank canvas.
 */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type WheelEvent,
} from 'react'
import { Eye, Focus, Minus, Move3d, Plus, RotateCcw, Spline, Waypoints } from 'lucide-react'
import type { OverlayKind, UniversalSceneV1 } from './types'
import type { ReplayReader } from './replay-loader'
import type { OrbitView, SceneExtras, SceneStats, Vec3, ViewerCamera, Viewport } from './universal-scene-renderer'

type RendererModule = typeof import('./universal-scene-renderer')
type UniversalRenderer = import('./universal-scene-renderer').UniversalRenderer

export type ViewerMode = 'webgl' | 'media' | 'svg' | 'disposed'

export interface ViewerStatus {
  mode: ViewerMode
  reason?: string
  camera: ViewerCamera['mode']
  frameCount: number
  stats?: SceneStats
  diagnostics?: number
}

export interface FallbackMediaItem {
  label: string
  /** Caller-resolved URL or data source of one engine-rendered frame. */
  src: string
  tStartS?: number
  tEndS?: number
}

export interface UniversalSceneViewerProps {
  scene: UniversalSceneV1
  replay: ReplayReader | null
  compareReplay?: ReplayReader | null
  /** Raw `meshes.v1.bin` for every STL/OBJ geom in the scene. */
  meshBuffer?: ArrayBuffer | null
  /** Wrap points, welded body frames and height samples the scene graph omits. */
  extras?: SceneExtras
  frameIndex: number
  camera?: ViewerCamera
  overlays?: OverlayKind[]
  /** Body names to trace; the manifest's `trailTargets` arrives here. */
  trailTargets?: string[]
  fallbackMedia?: readonly FallbackMediaItem[]
  onStatusChange?: (status: ViewerStatus) => void
  /** Injection seam for hosts that instrument the GPU boundary. */
  createRenderer?: typeof import('./universal-scene-renderer').createUniversalRenderer
  className?: string
  label?: string
}

const DEFAULT_OVERLAYS: OverlayKind[] = ['contacts', 'tendons', 'axes']
const SURFACE = 'var(--bg, #f7f6f2)'
const PANEL = 'var(--bg-panel, #efede7)'
const INK = 'var(--fg, #191918)'
const MUTED = 'var(--fg-muted, #5c5b57)'
const BORDER = 'var(--border, #e4e1d9)'
const ACCENT = 'var(--mode-accent, #966816)'

function fallbackMode(media: readonly FallbackMediaItem[] | undefined): ViewerMode {
  return media && media.length > 0 ? 'media' : 'svg'
}

function mediaFor(media: readonly FallbackMediaItem[] | undefined, timeS: number): FallbackMediaItem | null {
  if (!media || media.length === 0) return null
  return (
    media.find(
      (item) =>
        (item.tStartS === undefined || item.tStartS <= timeS) &&
        (item.tEndS === undefined || timeS <= item.tEndS),
    ) ??
    media[0] ??
    null
  )
}

function cameraValue(camera: ViewerCamera): string {
  if (camera.mode === 'named' && camera.name) return `named:${camera.name}`
  if (camera.mode === 'follow' && camera.followBody) return `follow:${camera.followBody}`
  return 'auto'
}

function toggleStyle(pressed: boolean): CSSProperties {
  return {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 28,
    height: 26,
    borderRadius: 6,
    border: `1px solid ${pressed ? ACCENT : BORDER}`,
    background: pressed ? 'var(--mode-accent-soft, #f5ecd7)' : 'transparent',
    color: pressed ? ACCENT : MUTED,
    cursor: 'pointer',
    flex: '0 0 auto',
  }
}

export function UniversalSceneViewer({
  scene,
  replay,
  compareReplay = null,
  meshBuffer = null,
  extras,
  frameIndex,
  camera,
  overlays,
  trailTargets = [],
  fallbackMedia,
  onStatusChange,
  createRenderer,
  className,
  label = '三维物理场景',
}: UniversalSceneViewerProps) {
  const stageRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const rendererRef = useRef<UniversalRenderer | null>(null)
  const [api, setApi] = useState<RendererModule | null>(null)
  const [viewport, setViewport] = useState<Viewport>({ width: 640, height: 360 })
  const [view, setView] = useState<OrbitView | null>(null)
  const [request, setRequest] = useState<ViewerCamera>(camera ?? { mode: 'auto' })
  const [active, setActive] = useState<OverlayKind[]>(overlays ?? DEFAULT_OVERLAYS)
  const [mode, setMode] = useState<ViewerMode>('svg')
  const [reason, setReason] = useState<string>('正在准备 WebGL')
  const [generation, setGeneration] = useState(0)

  const requested = useRef<ViewerCamera>(camera ?? { mode: 'auto' })
  const reportedMode = useRef<ViewerMode | null>(null)
  const reportedOnce = useRef(false)
  const drag = useRef<{ id: number; x: number; y: number; pan: boolean } | null>(null)
  const report = useRef(onStatusChange)
  const media = useRef(fallbackMedia)
  const viewportRef = useRef(viewport)
  report.current = onStatusChange
  media.current = fallbackMedia
  viewportRef.current = viewport

  const total = Math.max(replay?.frameCount ?? 0, 0)
  const frame = total > 0 ? Math.min(Math.max(Math.trunc(frameIndex), 0), total - 1) : 0
  const timeS = replay && total > 0 ? replay.timeAt(frame) : 0
  const overlaySet = useMemo(() => new Set(active), [active])
  const motion = useMemo(
    () => (api ? api.motionPoints(scene, replay, 20, extras) : []),
    [api, scene, replay, extras],
  )
  const trailPoints = useMemo(() => {
    if (!api || !replay) return []
    return trailTargets
      .map((target) => ({ target, points: api.buildTrail(scene, replay, target) }))
      .filter((entry): entry is { target: string; points: Float32Array } => entry.points !== null)
  }, [api, scene, replay, trailTargets])

  const followPose = useMemo(() => {
    if (!api || request.mode !== 'follow' || !request.followBody) return null
    return api.bodyPose(scene, replay, frame, request.followBody, extras)
  }, [api, scene, replay, frame, request, extras])

  const effectiveView = useMemo(() => {
    if (!view) return null
    if (request.mode === 'follow' && followPose) return { ...view, target: followPose.pos }
    return view
  }, [view, request.mode, followPose])

  // Load the renderer module once; three stays in its own lazy chunk.
  useEffect(() => {
    let live = true
    void import('./universal-scene-renderer')
      .then((module) => {
        if (live) setApi(module)
      })
      .catch((error: unknown) => {
        if (!live) return
        setReason(`三维模块加载失败：${error instanceof Error ? error.message : String(error)}`)
        setMode(fallbackMode(media.current))
      })
    return () => {
      live = false
    }
  }, [])

  useEffect(() => {
    if (!camera) return
    if (cameraValue(camera) === cameraValue(requested.current)) return
    requested.current = camera
    setRequest(camera)
  }, [camera])

  useEffect(() => {
    if (overlays) setActive(overlays)
  }, [overlays])

  // Measure the stage; the renderer needs real CSS pixels, not a fixed ratio.
  useEffect(() => {
    const element = stageRef.current
    if (!element) return
    const measure = (): void => {
      const width = element.clientWidth
      const height = element.clientHeight
      if (width > 0 && height > 0) setViewport({ width, height })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  // Project the requested camera into orbit parameters. One owner: this effect.
  useEffect(() => {
    if (!api) return
    if (request.mode === 'named' && request.name) {
      const named = api.namedCameraView(
        scene,
        api.resolvePoses(scene, replay, frame, extras).poses,
        request.name,
        viewportRef.current,
        motion,
      )
      if (named) setView(named)
      else setReason(`场景没有相机 ${request.name}`)
      return
    }
    setView(api.autoView(scene, viewportRef.current, motion))
  }, [api, scene, replay, request, viewport.width, viewport.height, extras, frame, motion])

  // Create or rebuild the GPU renderer. Any scene/replay identity change starts
  // a fresh resource set; the previous one is fully disposed synchronously.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!api || !canvas) return
    if (typeof WebGL2RenderingContext === 'undefined') {
      setMode(fallbackMode(media.current))
      setReason('当前环境没有 WebGL2')
      return
    }
    let renderer: UniversalRenderer | null = null
    try {
      const context = canvas.getContext('webgl2', { alpha: true, antialias: true, depth: true })
      if (!context) {
        setMode(fallbackMode(media.current))
        setReason('WebGL2 上下文不可用')
        return
      }
      renderer = (createRenderer ?? api.createUniversalRenderer)(canvas, context as WebGL2RenderingContext, {
        scene,
        replay,
        compareReplay,
        meshBuffer,
        extras,
      })
    } catch (error) {
      setMode(fallbackMode(media.current))
      setReason(`WebGL 初始化失败：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    renderer.resize(viewportRef.current, window.devicePixelRatio || 1)
    rendererRef.current = renderer
    reportedOnce.current = false
    setMode('webgl')
    setReason('')
    return () => {
      const previous = renderer
      // The context-loss handler already disposed it and cleared the slot.
      const stillActive = rendererRef.current === previous
      if (stillActive) rendererRef.current = null
      if (!previous || !stillActive) return
      previous.dispose()
      report.current?.({
        mode: 'disposed',
        camera: requested.current.mode,
        frameCount: total,
        stats: previous.stats(),
        diagnostics: previous.diagnostics().length,
      })
    }
    // `viewport`, `report` and `media` are read through refs on purpose: a
    // resize or a new callback must not recreate the GPU context.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, scene, replay, compareReplay, meshBuffer, extras, generation, createRenderer])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const lost = (event: Event): void => {
      // preventDefault is what lets the browser hand the context back later.
      event.preventDefault()
      const previous = rendererRef.current
      rendererRef.current = null
      previous?.dispose()
      setMode(fallbackMode(media.current))
      setReason('WebGL 上下文已丢失')
    }
    const restored = (): void => {
      setReason('正在恢复 WebGL')
      setGeneration((value) => value + 1)
    }
    canvas.addEventListener('webglcontextlost', lost)
    canvas.addEventListener('webglcontextrestored', restored)
    return () => {
      canvas.removeEventListener('webglcontextlost', lost)
      canvas.removeEventListener('webglcontextrestored', restored)
    }
  }, [])

  // Draw the current frame. This is the only place the GPU clock advances.
  useEffect(() => {
    const renderer = rendererRef.current
    if (!renderer || !effectiveView) return
    renderer.resize(viewport, window.devicePixelRatio || 1)
    renderer.update({ frameIndex: frame, overlays: overlaySet, view: effectiveView, trailTargets })
    if (!reportedOnce.current) {
      reportedOnce.current = true
      report.current?.({
        mode: 'webgl',
        camera: request.mode,
        frameCount: total,
        stats: renderer.stats(),
        diagnostics: renderer.diagnostics().length,
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, effectiveView, frame, overlaySet, viewport, trailTargets, generation])

  useEffect(() => {
    if (reportedMode.current === mode) return
    reportedMode.current = mode
    if (mode === 'disposed') return
    report.current?.({ mode, reason, camera: request.mode, frameCount: total })
  }, [mode, reason, request.mode, total])

  const resetView = (): void => {
    if (!api) return
    if (request.mode === 'named' && request.name) {
      const named = api.namedCameraView(
        scene,
        api.resolvePoses(scene, replay, frame, extras).poses,
        request.name,
        viewport,
        motion,
      )
      if (named) setView(named)
      return
    }
    setView(api.autoView(scene, viewport, motion))
  }

  const chooseCamera = (value: string): void => {
    const next: ViewerCamera = value.startsWith('named:')
      ? { mode: 'named', name: value.slice(6) }
      : value.startsWith('follow:')
        ? { mode: 'follow', followBody: value.slice(7) }
        : { mode: 'auto' }
    requested.current = next
    setRequest(next)
  }

  const toggleOverlay = (kind: OverlayKind): void => {
    setActive((current) =>
      current.includes(kind) ? current.filter((entry) => entry !== kind) : [...current, kind],
    )
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (!api || !view || event.altKey || event.ctrlKey || event.metaKey) return
    switch (event.key) {
      case 'ArrowLeft':
        setView(api.orbitBy(view, -0.12, 0))
        break
      case 'ArrowRight':
        setView(api.orbitBy(view, 0.12, 0))
        break
      case 'ArrowUp':
        setView(api.orbitBy(view, 0, 0.09))
        break
      case 'ArrowDown':
        setView(api.orbitBy(view, 0, -0.09))
        break
      case '+':
      case '=':
        setView(api.zoomAtPointer(view, 1.25, [0, 0], viewport))
        break
      case '-':
        setView(api.zoomAtPointer(view, 0.8, [0, 0], viewport))
        break
      case 'Home':
        resetView()
        break
      default:
        return
    }
    event.preventDefault()
    event.stopPropagation()
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>): void {
    if (event.button !== 0 || !event.isPrimary) return
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, pan: event.shiftKey }
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>): void {
    const start = drag.current
    if (!start || start.id !== event.pointerId || !api || !view) return
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    setView(start.pan ? api.panBy(view, dx, dy, viewport) : api.orbitBy(view, -dx * 0.006, dy * 0.005))
    drag.current = { ...start, x: event.clientX, y: event.clientY }
  }

  function onWheel(event: WheelEvent<HTMLDivElement>): void {
    if (!api || !view || event.ctrlKey || event.metaKey) return
    event.preventDefault()
    const rect = event.currentTarget.getBoundingClientRect()
    const nx = rect.width > 0 ? ((event.clientX - rect.left) / rect.width) * 2 - 1 : 0
    const ny = rect.height > 0 ? 1 - ((event.clientY - rect.top) / rect.height) * 2 : 0
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : 1)
    setView(api.zoomAtPointer(view, Math.exp(-delta * 0.0012), [nx, ny], viewport))
  }

  const diagnostics = rendererRef.current?.diagnostics().length ?? 0
  const meshExtents = useMemo(() => {
    if (!api || !meshBuffer) return null
    const map: Record<string, { center: Vec3; half: Vec3 }> = {}
    for (const geom of scene.geoms) {
      if (geom.type !== 'mesh' || !geom.meshRef) continue
      const extent = api.meshExtent(geom, scene.meshes, meshBuffer)
      if (extent) map[geom.meshRef] = extent
    }
    return map
  }, [api, scene, meshBuffer])
  const shapes = useMemo(() => {
    if (!api || mode !== 'svg' || !effectiveView || viewport.width < 2 || viewport.height < 2) return []
    const poses = api.resolvePoses(scene, replay, frame, extras).poses
    return api.buildFallbackShapes({
      scene,
      poses,
      view: effectiveView,
      viewport,
      overlays: overlaySet,
      contacts: replay ? replay.contactsAt(frame) : [],
      trails: trailPoints.map((entry) => ({
        label: entry.target,
        points: entry.points,
        visibleFrames: frame + 1,
      })),
      tendons: (extras?.tendonPaths ?? []).map((path) => ({
        rgba: path.rgba ?? [0.62, 0.63, 0.66, 1],
        points: path.anchors.flatMap((anchor) => {
          const body = scene.bodies.find((entry) => entry.name === anchor.body)
          const pose = body ? poses.get(body.id) : undefined
          return pose ? [api.worldAnchorPoint(pose, anchor.localPos)] : []
        }),
      })),
      extent: api.sceneRadius(scene, motion),
      meshExtents: meshExtents ?? undefined,
      maxNormal: api.maxNormalForce(replay),
    })
  }, [api, mode, scene, replay, frame, extras, effectiveView, viewport, overlaySet, trailPoints, motion, meshExtents])

  const notice =
    mode === 'media'
      ? '引擎渲染帧回退 · 物理真值来自 MuJoCo，本视图不是实时三维'
      : mode === 'svg'
        ? `二维投影回退${reason ? ` · ${reason}` : ''}`
        : ''
  const statusText = [
    mode === 'webgl' ? '实时三维' : mode === 'media' ? '引擎帧回退' : '二维投影',
    `${total} 帧`,
    `第 ${total > 0 ? frame + 1 : 0} 帧`,
    `相机${
      request.mode === 'named'
        ? ` ${request.name ?? ''}`
        : request.mode === 'follow'
          ? ` 跟随 ${request.followBody ?? ''}`
          : ' 自动取景'
    }`,
    diagnostics > 0 ? `${diagnostics} 条渲染提示` : '',
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <div
      className={className}
      style={{
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        width: '100%',
        minWidth: 0,
        height: '100%',
        minHeight: 220,
        color: INK,
        background: SURFACE,
        borderRadius: 10,
        overflow: 'hidden',
      }}
    >
      <div
        ref={stageRef}
        role="group"
        aria-label={`${label}，${statusText}。拖动旋转，Shift 拖动平移，滚轮缩放，方向键与加减键控制视角，Home 复位`}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={() => {
          drag.current = null
        }}
        onLostPointerCapture={() => {
          drag.current = null
        }}
        onWheel={onWheel}
        onDoubleClick={resetView}
        style={{
          position: 'relative',
          flex: '1 1 auto',
          minHeight: 180,
          background: mode === 'webgl' ? SURFACE : PANEL,
          cursor: mode === 'webgl' ? 'grab' : 'default',
          touchAction: 'none',
          overflow: 'hidden',
        }}
      >
        <canvas
          ref={canvasRef}
          data-role="universal-scene-canvas"
          hidden={mode !== 'webgl'}
          aria-hidden="true"
          style={{ display: mode === 'webgl' ? 'block' : 'none', width: '100%', height: '100%' }}
        />
        {mode === 'media' &&
          (() => {
            const item = mediaFor(media.current, timeS)
            return item ? (
              <figure style={{ margin: 0, display: 'flex', flexDirection: 'column', height: '100%' }}>
                <img
                  src={item.src}
                  alt={`引擎渲染帧：${item.label}`}
                  style={{ width: '100%', height: '100%', objectFit: 'contain', background: PANEL }}
                />
                <figcaption style={{ fontSize: 12, color: MUTED, padding: '4px 8px' }}>{item.label}</figcaption>
              </figure>
            ) : null
          })()}
        {mode === 'svg' && effectiveView && (
          <svg
            data-role="universal-scene-fallback"
            viewBox={`0 0 ${viewport.width} ${viewport.height}`}
            preserveAspectRatio="none"
            role="img"
            aria-label={`二维投影：${label}`}
            style={{ display: 'block', width: '100%', height: '100%' }}
          >
            {shapes.map((shape) =>
              shape.type === 'polygon' ? (
                <polygon
                  key={shape.key}
                  data-shape={shape.key}
                  points={shape.points.map((point) => `${point[0].toFixed(2)},${point[1].toFixed(2)}`).join(' ')}
                  fill={shape.fill}
                  stroke={shape.stroke}
                  strokeWidth={1}
                  opacity={shape.opacity}
                />
              ) : shape.type === 'circle' ? (
                <circle
                  key={shape.key}
                  data-shape={shape.key}
                  cx={shape.cx}
                  cy={shape.cy}
                  r={shape.radius}
                  fill={shape.fill}
                  stroke={shape.stroke}
                  strokeWidth={1}
                  opacity={shape.opacity}
                />
              ) : (
                <line
                  key={shape.key}
                  data-shape={shape.key}
                  x1={shape.x1}
                  y1={shape.y1}
                  x2={shape.x2}
                  y2={shape.y2}
                  stroke={shape.stroke}
                  strokeWidth={shape.width}
                  opacity={shape.opacity}
                />
              ),
            )}
          </svg>
        )}
        {notice && (
          <div
            data-role="universal-scene-notice"
            style={{
              position: 'absolute',
              left: 8,
              right: 8,
              bottom: 8,
              padding: '6px 10px',
              borderRadius: 8,
              fontSize: 12,
              color: INK,
              background: 'color-mix(in srgb, var(--bg-panel, #efede7) 88%, transparent)',
              border: `1px solid ${BORDER}`,
              display: 'flex',
              gap: 8,
              alignItems: 'center',
              flexWrap: 'wrap',
            }}
          >
            <span style={{ minWidth: 0, flex: '1 1 180px' }}>{notice}</span>
            <button
              type="button"
              onClick={() => setGeneration((value) => value + 1)}
              style={{
                border: `1px solid ${BORDER}`,
                background: 'transparent',
                color: ACCENT,
                borderRadius: 6,
                padding: '2px 8px',
                cursor: 'pointer',
              }}
            >
              重试 WebGL
            </button>
          </div>
        )}
      </div>

      <div
        role="toolbar"
        aria-label="三维视图控制"
        style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center', padding: '0 6px 2px', minWidth: 0 }}
      >
        <button
          type="button"
          aria-pressed={active.includes('contacts')}
          aria-label="接触力箭头"
          title="接触力箭头：长度按法向力，颜色按切向滑移比"
          onClick={() => toggleOverlay('contacts')}
          style={toggleStyle(active.includes('contacts'))}
        >
          <Waypoints size={14} aria-hidden />
        </button>
        <button
          type="button"
          aria-pressed={active.includes('trails')}
          aria-label="运动轨迹"
          title="任意刚体历史轨迹"
          disabled={trailPoints.length === 0}
          onClick={() => toggleOverlay('trails')}
          style={toggleStyle(active.includes('trails'))}
        >
          <Spline size={14} aria-hidden />
        </button>
        <button
          type="button"
          aria-pressed={active.includes('collision-geoms')}
          aria-label="碰撞几何线框"
          title="切换视觉几何与碰撞体线框"
          onClick={() => toggleOverlay('collision-geoms')}
          style={toggleStyle(active.includes('collision-geoms'))}
        >
          <Move3d size={14} aria-hidden />
        </button>
        <button
          type="button"
          aria-pressed={active.includes('tendons')}
          aria-label="肌腱"
          title="肌腱或线缆路径"
          disabled={(extras?.tendonPaths ?? []).length === 0}
          onClick={() => toggleOverlay('tendons')}
          style={toggleStyle(active.includes('tendons'))}
        >
          <Eye size={14} aria-hidden />
        </button>
        <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, color: MUTED, minWidth: 0 }}>
          <Focus size={14} aria-hidden />
          <select
            aria-label="视角"
            value={cameraValue(request)}
            onChange={(event) => chooseCamera(event.target.value)}
            style={{
              maxWidth: 148,
              minWidth: 0,
              fontSize: 12,
              color: INK,
              background: PANEL,
              border: `1px solid ${BORDER}`,
              borderRadius: 6,
              padding: '3px 4px',
            }}
          >
            <option value="auto">自动取景</option>
            {scene.cameras.map((entry) => (
              <option key={`named-${entry.id}`} value={`named:${entry.name}`}>
                相机 {entry.name}
              </option>
            ))}
            {scene.bodies
              .filter((body) => replay?.meta.dynamicBodyIds.includes(body.id))
              .map((body) => (
                <option key={`follow-${body.id}`} value={`follow:${body.name}`}>
                  跟随 {body.name}
                </option>
              ))}
          </select>
        </label>
        <button
          type="button"
          aria-label="缩小"
          title="缩小 (-)"
          onClick={() => {
            if (api && view) setView(api.zoomAtPointer(view, 0.8, [0, 0], viewport))
          }}
          style={toggleStyle(false)}
        >
          <Minus size={14} aria-hidden />
        </button>
        <button
          type="button"
          aria-label="放大"
          title="放大 (+)"
          onClick={() => {
            if (api && view) setView(api.zoomAtPointer(view, 1.25, [0, 0], viewport))
          }}
          style={toggleStyle(false)}
        >
          <Plus size={14} aria-hidden />
        </button>
        <button type="button" aria-label="复位视角" title="复位视角 (Home)" onClick={resetView} style={toggleStyle(false)}>
          <RotateCcw size={14} aria-hidden />
        </button>
        <span style={{ fontSize: 11, color: MUTED, marginLeft: 'auto', whiteSpace: 'nowrap' }}>
          {total > 0 ? `${frame + 1}/${total} · ${timeS.toFixed(2)} s` : '无回放'}
        </span>
      </div>
      <p
        data-role="universal-scene-status"
        style={{ margin: 0, padding: '0 8px 8px', fontSize: 11, color: MUTED, minHeight: 14 }}
      >
        {statusText}
      </p>
    </div>
  )
}
