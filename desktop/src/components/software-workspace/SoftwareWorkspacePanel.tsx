import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
} from 'react'
import {
  AppWindow,
  Box,
  Check,
  ChevronDown,
  CircleAlert,
  Clock3,
  Columns2,
  Hand,
  LoaderCircle,
  Maximize2,
  Minimize2,
  Minus,
  MonitorOff,
  Plus,
  RefreshCw,
  Scaling,
  Settings2,
  Square,
  X,
} from 'lucide-react'
import type { ToolPreviewState } from '../../tooling/tool-preview-state'
import type { SoftwareWorkspaceController } from '../../tooling/use-software-workspace'
import { hasRunningSoftware } from '../../tooling/software-workspace-types'
import { SoftwareCanvas, type SoftwareZoom } from './SoftwareCanvas'
import { SoftwareInputBar } from './SoftwareInputBar'
import { SoftwareLauncher } from './SoftwareLauncher'
import { useSoftwareFullscreen } from './use-software-fullscreen'
import { useSoftwareWindowFit } from './use-software-window-fit'
import { clampSoftwareZoom } from './use-software-viewport-navigation'

const zoomOptions = ['fit', 0.5, 0.75, 1, 1.5, 2] as const satisfies readonly SoftwareZoom[]

const resolutionGroups = [
  {
    label: '紧凑 / 分屏',
    options: [
      { value: '960x720', label: '960 × 720' },
      { value: '1024x768', label: '1024 × 768' },
      { value: '1280x800', label: '1280 × 800' },
    ],
  },
  {
    label: '高清 / 全高清',
    options: [
      { value: '1440x900', label: '1440 × 900' },
      { value: '1600x1000', label: '1600 × 1000' },
      { value: '1920x1080', label: '1920 × 1080 (FHD)' },
      { value: '1920x1200', label: '1920 × 1200 (16:10)' },
    ],
  },
  {
    label: '超清 / 2K · 4K',
    options: [
      { value: '2560x1440', label: '2560 × 1440 (2K QHD)' },
      { value: '2560x1600', label: '2560 × 1600 (2.5K)' },
      { value: '3200x1800', label: '3200 × 1800 (3K)' },
      { value: '3840x2160', label: '3840 × 2160 (4K UHD)' },
    ],
  },
] as const

/** Adaptive IDE workbench dock. Narrow landscape frames switch into a compact
 * monitor + console split; wide or fitted sessions use the full studio stage. */
export function SoftwareWorkspacePanel({
  controller,
  width,
  wide,
  canWide,
  activity,
  onToggleWide,
  onClose,
}: {
  readonly controller: SoftwareWorkspaceController
  readonly width: number
  readonly wide?: boolean
  readonly canWide?: boolean
  readonly activity?: ToolPreviewState
  readonly onToggleWide?: () => void
  readonly onClose: () => void
}): ReactElement {
  const { state, frame, mode, error, busy, command } = controller
  const panel = useRef<HTMLElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const { fullscreen, fullscreenError, toggleFullscreen } = useSoftwareFullscreen(panel)
  const [launcher, setLauncher] = useState(false)
  const [fullscreenTools, setFullscreenTools] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [fitTarget, setFitTarget] = useState('')
  const [stopping, setStopping] = useState(false)
  const [clock, setClock] = useState(Date.now())
  const [zoomChoice, setZoomChoice] = useState<{
    target: string
    zoom: SoftwareZoom
    free?: boolean
  }>()
  const [panTarget, setPanTarget] = useState('')

  const zoomTarget = frame ? `${frame.sessionId}:${frame.windowId}:${frame.mode}` : ''
  const shownZoom = zoomChoice?.target === zoomTarget ? zoomChoice : undefined
  const zoom = shownZoom?.zoom ?? 'fit'
  const freeZoom = shownZoom?.free === true
  const panMode = freeZoom && panTarget === zoomTarget

  const currentScale = useCallback((): number => {
    if (typeof zoom === 'number') return zoom
    if (!frame) return 1
    const bounds = viewport.current?.querySelector('img')?.getBoundingClientRect()
    return bounds?.width ? bounds.width / frame.width : 1
  }, [frame, zoom])

  const changeFreeZoom = useCallback(
    (scale: number) => {
      setZoomChoice({ target: zoomTarget, zoom: clampSoftwareZoom(scale), free: true })
    },
    [zoomTarget],
  )

  const user = state?.control === 'user'
  const dialogControl = state?.control === 'pending' && frame?.dialog
  const canType = (user || dialogControl) && frame?.mode === 'window'
  const fitRequested = !!fitTarget && fitTarget === zoomTarget
  const fitWindow = fitRequested && user && frame?.mode === 'window' && !frame.dialog
  useSoftwareWindowFit(viewport, fitWindow ? frame : undefined, fitTarget, busy, command)

  const isLandscapeFrame = !!frame && frame.width / frame.height > 1.22
  const monitorLayout =
    !!frame && !fullscreen && zoom === 'fit' && !fitRequested && isLandscapeFrame && width < 680

  const hasApps = hasRunningSoftware(state)
  const windows = state?.windows ?? []
  const visibleWindows = windows.filter(
    (win) =>
      Boolean(win.title.trim()) ||
      win.dialog ||
      win.id === controller.selectedWindow ||
      win.id === frame?.windowId,
  )
  const solidworks =
    state?.applications.some((app) => app.kind === 'solidworks' && app.running) ?? false
  const age = frame ? Math.max(0, Math.floor((clock - frame.timestamp) / 1000)) : 0
  const label =
    state?.state === 'error'
      ? '连接中断'
      : state?.state === 'stopped'
        ? '已结束'
        : hasApps
          ? state?.control === 'pending'
            ? '等待当前操作完成'
            : user
              ? '由你操作'
              : '模型可操作'
          : '等待启动软件'

  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => {
    const escape = (event: KeyboardEvent): void => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229
      )
        return
      if (stopping) setStopping(false)
      else if (launcher) setLauncher(false)
      else if (fullscreen) void toggleFullscreen()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [fullscreen, launcher, stopping, toggleFullscreen])

  const launch = async (path: string): Promise<void> => {
    setLauncher(false)
    await controller.command({ operation: 'open', input: { path } })
  }

  const togglePan = (): void => {
    if (panMode) {
      setPanTarget('')
      return
    }
    if (!freeZoom) changeFreeZoom(currentScale())
    setPanTarget(zoomTarget)
  }

  const stepZoom = (factor: number): void => {
    changeFreeZoom(currentScale() * factor)
  }

  const takeAndFit = (): void => {
    if (!frame) return
    setPanTarget('')
    setFitTarget(zoomTarget)
    setZoomChoice({ target: zoomTarget, zoom: 'fit' })
    if (mode === 'model') controller.setMode('window')
    if (!user && state?.control !== 'pending') {
      void controller.command({ operation: 'control', input: { heldByUser: true } })
    }
  }

  const renderZoomSelect = (hudStyle: boolean): ReactElement | null => {
    if (!frame) return null
    return (
      <div
        className={`software-workspace__select-wrap${hudStyle ? ' software-workspace__select-wrap--hud' : ''}`}
      >
        <select
          className="software-workspace__zoom"
          aria-label="画面缩放"
          title="Ctrl + 滚轮缩放画面，中键拖动平移"
          value={freeZoom ? 'free' : zoom}
          onChange={(event) => {
            if (event.target.value === 'free') {
              changeFreeZoom(currentScale())
              return
            }
            setPanTarget('')
            const choice = zoomOptions.find((option) => String(option) === event.target.value)
            if (choice !== undefined) setZoomChoice({ target: zoomTarget, zoom: choice })
          }}
        >
          {zoomOptions.map((option) => (
            <option value={option} key={option}>
              {option === 'fit' ? '适应' : `${option * 100}%`}
            </option>
          ))}
          <option value="free">
            {freeZoom && typeof zoom === 'number' ? `${Math.round(zoom * 100)}%` : '自由缩放'}
          </option>
        </select>
        <ChevronDown size={10} className="software-workspace__select-caret" aria-hidden="true" />
      </div>
    )
  }

  const renderWindowSizeSelect = (hudStyle: boolean): ReactElement | null => {
    if (!frame || !user || frame.mode !== 'window' || frame.dialog) return null
    return (
      <div
        className={`software-workspace__select-wrap${hudStyle ? ' software-workspace__select-wrap--hud' : ''}`}
      >
        <select
          aria-label="调整软件窗口尺寸"
          value={fitWindow ? 'fit' : ''}
          disabled={busy}
          onChange={(event) => {
            const value = event.target.value
            if (value === 'fit') {
              setFitTarget(zoomTarget)
              setZoomChoice({ target: zoomTarget, zoom: 'fit' })
              return
            }
            setFitTarget('')
            if (!value) return
            const [w, h] = value.split('x').map(Number)
            if (w === undefined || h === undefined) return
            void controller.command({
              operation: 'resize',
              input: { windowId: frame.windowId, width: w, height: h },
            })
          }}
        >
          <option value="">{hudStyle ? '尺寸' : '手动调整'}</option>
          <option value="fit">随侧窗自适应</option>
          {resolutionGroups.map((group) => (
            <optgroup label={group.label} key={group.label}>
              {group.options.map((option) => (
                <option value={option.value} key={option.value}>
                  {option.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        <ChevronDown size={10} className="software-workspace__select-caret" aria-hidden="true" />
      </div>
    )
  }

  const canvasOverlay = (
    <>
      {solidworks && (
        <div className="software-workspace__floating-views">
          <div role="group" aria-label="显示内容">
            <button
              type="button"
              aria-pressed={mode === 'window'}
              onClick={() => controller.setMode('window')}
            >
              软件窗口
            </button>
            <button
              type="button"
              aria-pressed={mode === 'model'}
              onClick={() => controller.setMode('model')}
            >
              <Box size={11} />
              模型视图
            </button>
          </div>
          {mode === 'model' && (
            <div className="software-workspace__select-wrap software-workspace__select-wrap--hud">
              <select
                aria-label="模型方向"
                defaultValue=""
                disabled={!user || busy}
                onChange={(event) => {
                  const preset = event.target.value as 'isometric' | 'front' | 'top' | 'right'
                  event.target.value = ''
                  void controller.command({ operation: 'view', input: { preset } })
                }}
              >
                <option value="" disabled>
                  切换视角
                </option>
                <option value="isometric">等轴测</option>
                <option value="front">前视</option>
                <option value="top">俯视</option>
                <option value="right">右视</option>
              </select>
              <ChevronDown
                size={10}
                className="software-workspace__select-caret"
                aria-hidden="true"
              />
            </div>
          )}
        </div>
      )}
      {frame && !monitorLayout && (
        <div className="software-workspace__hud" role="toolbar" aria-label="画布视图控制">
          <button
            type="button"
            className="software-workspace__hud-btn"
            aria-label="平移画面"
            aria-pressed={panMode}
            title="开启后用左键拖动画面（中键随时可拖）"
            onClick={togglePan}
          >
            <Hand size={13} />
          </button>
          <span className="software-workspace__hud-sep" aria-hidden="true" />
          <button
            type="button"
            className="software-workspace__hud-btn"
            aria-label="缩小画面"
            title="缩小（Ctrl + 滚轮）"
            onClick={() => stepZoom(0.85)}
          >
            <Minus size={12} />
          </button>
          {freeZoom && typeof zoom === 'number' && (
            <input
              type="range"
              className="software-workspace__hud-slider"
              aria-label="自由缩放比例"
              min={10}
              max={400}
              step={1}
              value={Math.round(zoom * 100)}
              onChange={(event) => changeFreeZoom(event.target.valueAsNumber / 100)}
            />
          )}
          {renderZoomSelect(true)}
          <button
            type="button"
            className="software-workspace__hud-btn"
            aria-label="放大画面"
            title="放大（Ctrl + 滚轮）"
            onClick={() => stepZoom(1.18)}
          >
            <Plus size={12} />
          </button>
          {user && frame.mode === 'window' && !frame.dialog && (
            <>
              <span className="software-workspace__hud-sep" aria-hidden="true" />
              <button
                type="button"
                className="software-workspace__hud-btn software-workspace__hud-btn--label"
                aria-pressed={fitWindow}
                disabled={busy}
                title="自动调整后台软件窗口大小以铺满侧栏"
                onClick={() => {
                  if (fitWindow) {
                    setFitTarget('')
                  } else {
                    setFitTarget(zoomTarget)
                    setPanTarget('')
                    setZoomChoice({ target: zoomTarget, zoom: 'fit' })
                  }
                }}
              >
                <Scaling size={12} />
                贴合
              </button>
              {renderWindowSizeSelect(true)}
            </>
          )}
        </div>
      )}
    </>
  )

  return (
    <aside
      ref={panel}
      className={`software-workspace${fullscreen ? ' software-workspace--expanded' : ''}${fullscreen && fullscreenTools ? ' software-workspace--fullscreen-tools' : ''}`}
      data-layout={monitorLayout ? 'monitor' : 'stage'}
      style={{ '--software-width': `${width}px` } as CSSProperties}
      aria-label="软件工作区"
    >
      <header className="software-workspace__header">
        {visibleWindows.length > 0 ? (
          <div className="software-workspace__tabs" role="tablist" aria-label="软件窗口">
            {visibleWindows.length > 1 && (
              <button
                type="button"
                role="tab"
                className="software-workspace__tab software-workspace__tab--auto"
                aria-selected={!controller.selectedWindow}
                title="自动跟随当前活动窗口"
                onClick={() => controller.selectWindow('')}
              >
                自动
              </button>
            )}
            {visibleWindows.map((win) => {
              const selected =
                visibleWindows.length === 1 ? true : controller.selectedWindow === win.id
              const followed =
                visibleWindows.length > 1 && !controller.selectedWindow && frame?.windowId === win.id
              return (
                <button
                  type="button"
                  role="tab"
                  key={win.id}
                  className="software-workspace__tab"
                  aria-selected={selected}
                  data-current={followed || undefined}
                  title={win.title || '未命名窗口'}
                  onClick={() => {
                    if (visibleWindows.length === 1) return
                    controller.selectWindow(controller.selectedWindow === win.id ? '' : win.id)
                  }}
                >
                  {win.dialog ? (
                    <span className="software-workspace__tab-dialog-dot" aria-hidden="true" />
                  ) : (
                    <AppWindow size={13} strokeWidth={1.6} aria-hidden="true" />
                  )}
                  <span>{win.title || '未命名窗口'}</span>
                </button>
              )
            })}
            <button
              type="button"
              className="software-workspace__tab-add"
              aria-label="启动软件"
              title="启动软件"
              aria-expanded={launcher}
              disabled={busy || !controller.available}
              onClick={() => setLauncher((value) => !value)}
            >
              <Plus size={14} />
            </button>
          </div>
        ) : (
          <div className="software-workspace__heading">
            <AppWindow size={15} strokeWidth={1.6} aria-hidden="true" />
            <strong>软件工作区</strong>
            <button
              type="button"
              className="software-workspace__tab-add"
              aria-label="启动软件"
              title="启动软件"
              aria-expanded={launcher}
              disabled={busy || !controller.available}
              onClick={() => setLauncher((value) => !value)}
            >
              <Plus size={14} />
            </button>
          </div>
        )}
        <div className="software-workspace__actions">
          {fullscreen && (
            <button
              type="button"
              className="software-workspace__icon-btn"
              title="全屏控制"
              aria-label="全屏控制"
              aria-expanded={fullscreenTools}
              onClick={() => setFullscreenTools((open) => !open)}
            >
              <Settings2 size={14} />
            </button>
          )}
          {hasApps && (
            <button
              type="button"
              className="software-workspace__icon-btn software-workspace__stop"
              title="结束后台软件"
              aria-label="结束软件工作区"
              onClick={() => setStopping(true)}
            >
              <Square size={12} />
            </button>
          )}
          <button
            type="button"
            className="software-workspace__icon-btn"
            title="刷新画面"
            aria-label="刷新软件画面"
            disabled={busy}
            onClick={() => {
              void controller.refresh()
            }}
          >
            <RefreshCw size={14} className={busy ? 'software-workspace__spin' : ''} />
          </button>
          {!fullscreen && canWide && onToggleWide && (
            <button
              type="button"
              className="software-workspace__icon-btn"
              aria-pressed={wide}
              title={wide ? '恢复侧栏宽度' : '展开宽屏工作台'}
              aria-label={wide ? '恢复侧栏宽度' : '展开宽屏工作台'}
              onClick={onToggleWide}
            >
              <Columns2 size={14} />
            </button>
          )}
          <button
            type="button"
            className="software-workspace__icon-btn"
            title={fullscreen ? '退出全屏' : '全屏显示软件工作区'}
            aria-label={fullscreen ? '退出软件全屏' : '软件工作区全屏'}
            onClick={() => {
              if (!fullscreen) {
                setFullscreenTools(false)
                setZoomChoice({ target: zoomTarget, zoom: 'fit' })
              }
              void toggleFullscreen()
            }}
          >
            {fullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
          <button
            type="button"
            className="software-workspace__icon-btn"
            title="隐藏工作区，软件继续运行"
            aria-label="隐藏软件工作区"
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>
      </header>
      {launcher && (
        <SoftwareLauncher
          installed={state?.installed}
          onLaunch={launch}
          onClose={() => setLauncher(false)}
        />
      )}
      {(fullscreenError || error || state?.detail) && (
        <div className="software-workspace__error" role="alert">
          <MonitorOff size={15} />
          <div>
            {fullscreenError || error || state?.detail}
            <button
              type="button"
              onClick={() => {
                void controller.refresh()
              }}
            >
              刷新状态
            </button>
          </div>
        </div>
      )}
      <SoftwareCanvas
        controller={controller}
        zoom={zoom}
        onZoom={changeFreeZoom}
        panMode={panMode}
        viewportRef={viewport}
        onLaunch={() => setLauncher(true)}
        overlay={canvasOverlay}
        compactMonitor={monitorLayout}
        activeAction={activity?.action}
      />
      {monitorLayout && frame && (
        <section className="software-workspace__console" aria-label="工作台控制">
          {activity?.active && activity.action && (
            <div className="software-workspace__console-active" role="status">
              <LoaderCircle size={12} className="software-workspace__spin" aria-hidden="true" />
              <span>
                正在执行 · {activity.action.title}
                {activity.action.target ? ` (${activity.action.target})` : ''}
              </span>
            </div>
          )}
          <div className="software-workspace__console-modes">
            <button
              type="button"
              className="software-workspace__console-card"
              disabled={busy || frame.dialog || mode === 'model'}
              onClick={takeAndFit}
            >
              <span className="software-workspace__console-card-head">
                <Scaling size={13} aria-hidden="true" />
                <strong>铺满侧栏</strong>
              </span>
              <small>重排窗口贴合侧栏，消除黑边</small>
            </button>
            {canWide && onToggleWide ? (
              <button
                type="button"
                className="software-workspace__console-card"
                onClick={onToggleWide}
              >
                <span className="software-workspace__console-card-head">
                  <Columns2 size={13} aria-hidden="true" />
                  <strong>宽屏工作台</strong>
                </span>
                <small>拉宽工作区，保持完整宽屏视野</small>
              </button>
            ) : (
              <button
                type="button"
                className="software-workspace__console-card"
                onClick={() => {
                  setFullscreenTools(false)
                  setZoomChoice({ target: zoomTarget, zoom: 'fit' })
                  void toggleFullscreen()
                }}
              >
                <span className="software-workspace__console-card-head">
                  <Maximize2 size={13} aria-hidden="true" />
                  <strong>全屏查看</strong>
                </span>
                <small>全屏沉浸查看与操作</small>
              </button>
            )}
          </div>
          <div className="software-workspace__console-bar">
            <span>视图缩放</span>
            <div className="software-workspace__console-controls">
              <button
                type="button"
                className="software-workspace__hud-btn"
                aria-label="缩小画面"
                title="缩小（Ctrl + 滚轮）"
                onClick={() => stepZoom(0.85)}
              >
                <Minus size={12} />
              </button>
              {renderZoomSelect(false)}
              <button
                type="button"
                className="software-workspace__hud-btn"
                aria-label="放大画面"
                title="放大（Ctrl + 滚轮）"
                onClick={() => stepZoom(1.18)}
              >
                <Plus size={12} />
              </button>
              <button
                type="button"
                className="software-workspace__hud-btn"
                aria-label="平移画面"
                aria-pressed={panMode}
                title="开启后用左键拖动画面（中键随时可拖）"
                onClick={togglePan}
              >
                <Hand size={12} />
              </button>
            </div>
          </div>
          {user && frame.mode === 'window' && !frame.dialog && (
            <div className="software-workspace__console-bar">
              <span>窗口尺寸</span>
              {renderWindowSizeSelect(false)}
            </div>
          )}
          {visibleWindows.length > 0 && (
            <div className="software-workspace__console-section">
              <div className="software-workspace__console-section-head">
                <span>运行窗口</span>
                <small>{`${frame.width}×${frame.height}`}</small>
              </div>
              <div className="software-workspace__console-list">
                {visibleWindows.map((win) => {
                  const isCurrent = frame.windowId === win.id
                  const winW = Math.max(0, win.rect[2] - win.rect[0])
                  const winH = Math.max(0, win.rect[3] - win.rect[1])
                  return (
                    <button
                      type="button"
                      key={win.id}
                      className="software-workspace__console-item"
                      aria-current={isCurrent ? 'true' : undefined}
                      onClick={() => controller.selectWindow(win.id)}
                    >
                      {win.dialog ? (
                        <span className="software-workspace__tab-dialog-dot" aria-hidden="true" />
                      ) : (
                        <AppWindow size={13} strokeWidth={1.6} aria-hidden="true" />
                      )}
                      <span className="software-workspace__console-item-title">
                        {win.title || '未命名窗口'}
                      </span>
                      <small>{`${winW}×${winH}`}</small>
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </section>
      )}
      {solidworks && mode === 'window' && !frame?.dialog && (
        <div className="software-workspace__render-note">
          3D 模型请切换到“模型视图”查看；软件窗口用于菜单与对话框操作。
        </div>
      )}
      {solidworks && mode === 'model' && !frame?.dialog && (
        <div className="software-workspace__render-note">
          模型视图用于观察和切换方向；点击菜单、输入文字请回到“软件窗口”。
        </div>
      )}
      {canType && frame && (
        <SoftwareInputBar
          busy={busy}
          onText={(text) =>
            controller.command({
              operation: 'input',
              input: { kind: 'text', windowId: frame.windowId, text },
            })
          }
          onKey={(key) =>
            controller.command({
              operation: 'input',
              input: { kind: 'key', windowId: frame.windowId, key },
            })
          }
        />
      )}
      {(activity?.actions?.length ?? 0) > 0 && activity && (
        <section className="software-workspace__activity" aria-label="软件操作记录">
          <div className="software-workspace__activity-toolbar">
            <span>
              {activity.active && activity.action
                ? `正在执行 · ${activity.action.title}`
                : `本轮已记录 ${activity.stepCount ?? activity.actions!.length} 项`}
            </span>
            <button
              type="button"
              className="software-workspace__activity-toggle"
              aria-expanded={historyOpen}
              aria-controls="software-operation-history"
              onClick={() => setHistoryOpen((open) => !open)}
            >
              操作记录 <span>{activity.actions!.length}</span>
              <ChevronDown size={12} aria-hidden="true" />
            </button>
          </div>
          {historyOpen && (
            <ol
              id="software-operation-history"
              className="software-workspace__activity-list"
              aria-label="最近软件操作"
            >
              {activity.actions!.map((item, index) => {
                const durationLabel =
                  item.durationMs !== undefined
                    ? `${(item.durationMs / 1000).toFixed(item.durationMs < 10000 ? 1 : 0)}s`
                    : `第 ${item.stepIndex ?? index + 1} 项`
                return (
                  <li key={item.id} data-status={item.status}>
                    <span className="software-workspace__activity-step" aria-hidden="true">
                      {item.status === '已完成' ? (
                        <Check size={12} />
                      ) : item.status === '失败' ? (
                        <CircleAlert size={12} />
                      ) : item.status === '执行中' ? (
                        <LoaderCircle size={12} className="software-workspace__spin" />
                      ) : (
                        <Clock3 size={12} />
                      )}
                    </span>
                    <div className="software-workspace__activity-entry">
                      <span>
                        {item.title}
                        {item.target ? ` · ${item.target}` : ''}
                      </span>
                      {item.error && <p>{item.error}</p>}
                    </div>
                    <div className="software-workspace__activity-receipt">
                      <span>{item.status}</span>
                      <small>{durationLabel}</small>
                    </div>
                  </li>
                )
              })}
            </ol>
          )}
        </section>
      )}
      <footer className="software-workspace__footer">
        <div role="status">
          <span
            className={`software-workspace__dot${state?.state === 'error' ? ' software-workspace__dot--error' : user ? ' software-workspace__dot--user' : hasApps ? ' software-workspace__dot--on' : ''}`}
          />
          <span className="software-workspace__status-label">{label}</span>
          <small>
            {frame
              ? `${age < 1 ? '刚刚更新' : `${age}s 前`} · ${frame.width}×${frame.height}`
              : '画面随软件启动显示'}
          </small>
        </div>
        {hasApps && (
          <button
            type="button"
            className={
              user
                ? 'software-workspace__takeover software-workspace__takeover--held'
                : 'software-workspace__takeover'
            }
            disabled={busy}
            onClick={() => {
              const take = !user && state?.control !== 'pending'
              if (take) {
                setPanTarget('')
                if (mode === 'model') controller.setMode('window')
              }
              void controller.command({ operation: 'control', input: { heldByUser: take } })
            }}
          >
            <Hand size={12} />
            {user ? '交还模型' : state?.control === 'pending' ? '取消接管' : '接管操作'}
          </button>
        )}
      </footer>
      {stopping && (
        <div
          className="software-workspace__confirm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="software-stop-title"
          onKeyDown={(event) => {
            if (event.key !== 'Tab') return
            const buttons = [...event.currentTarget.querySelectorAll('button')]
            const next =
              buttons[
                (buttons.indexOf(document.activeElement as HTMLButtonElement) +
                  (event.shiftKey ? -1 : 1) +
                  buttons.length) %
                  buttons.length
              ]
            event.preventDefault()
            next?.focus()
          }}
        >
          <div className="software-workspace__confirm-card">
            <span className="software-workspace__confirm-icon" aria-hidden="true">
              <MonitorOff size={18} />
            </span>
            <h3 id="software-stop-title">结束这个软件工作区？</h3>
            <p>本对话启动的软件将关闭，未保存的内容会丢失。请先让模型保存文件。</p>
            <div className="software-workspace__confirm-actions">
              <button type="button" onClick={() => setStopping(false)} autoFocus>
                继续工作
              </button>
              <button
                type="button"
                className="software-workspace__danger"
                onClick={() => {
                  setStopping(false)
                  void controller.command({ operation: 'close' })
                }}
              >
                结束工作区
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  )
}
