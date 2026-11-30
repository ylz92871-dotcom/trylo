import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react'
import { LoaderCircle, Plus } from 'lucide-react'
import type { PreviewAction } from '../../tooling/tool-preview-state'
import type { SoftwareWorkspaceController } from '../../tooling/use-software-workspace'
import {
  hasRunningSoftware,
  softwareFrameSource,
  type SoftwareFrame,
  type SoftwareInput,
  type SoftwareKey,
} from '../../tooling/software-workspace-types'
import { useSoftwareViewportNavigation } from './use-software-viewport-navigation'

export type SoftwareZoom = 'fit' | number
type Pixel = readonly [number, number]

function framePoint(
  event: { clientX: number; clientY: number },
  bounds: DOMRect,
  frame: SoftwareFrame,
): Pixel {
  return [
    Math.min(
      frame.width - 1,
      Math.max(0, Math.round(((event.clientX - bounds.left) * frame.width) / bounds.width)),
    ),
    Math.min(
      frame.height - 1,
      Math.max(0, Math.round(((event.clientY - bounds.top) * frame.height) / bounds.height)),
    ),
  ]
}

function hasPixels(image: HTMLImageElement, frame: SoftwareFrame): boolean {
  return (
    image.complete && image.naturalWidth === frame.width && image.naturalHeight === frame.height
  )
}

/** Only the displayed window's pixels accept input. Model images stay read-only. */
export function SoftwareCanvas({
  controller,
  zoom,
  onZoom,
  panMode,
  viewportRef,
  onLaunch,
  overlay,
  compactMonitor,
  activeAction,
}: {
  readonly controller: SoftwareWorkspaceController
  readonly zoom: SoftwareZoom
  readonly onZoom: (zoom: number) => void
  readonly panMode: boolean
  readonly viewportRef: RefObject<HTMLDivElement>
  readonly onLaunch: () => void
  readonly overlay?: ReactNode
  readonly compactMonitor?: boolean
  readonly activeAction?: PreviewAction
}): ReactElement {
  const { state, frame, busy, command, available } = controller
  const canvasRef = useRef<HTMLDivElement>(null)
  const image = useRef<HTMLImageElement>(null)
  const imeRef = useRef<HTMLTextAreaElement>(null)
  const composing = useRef(false)
  const lastRippleId = useRef('')
  const [imePos, setImePos] = useState<{ left: number; top: number }>({ left: 16, top: 16 })
  const [ripple, setRipple] = useState<{ leftPct: number; topPct: number; label: string } | null>(
    null,
  )
  const drag = useRef<{
    target: string
    pointerId: number
    bounds: DOMRect
    origin: Pixel
    start: Pixel
    path: Pixel[]
    button: 'left' | 'right'
  }>()
  const target =
    frame && `${frame.sessionId}:${frame.windowId}:${frame.mode}:${frame.width}x${frame.height}`
  const navigation = useSoftwareViewportNavigation(
    viewportRef,
    image,
    target,
    zoom,
    onZoom,
    panMode,
  )
  const interactive =
    (state?.control === 'user' || (state?.control === 'pending' && frame?.dialog)) &&
    frame?.mode === 'window' &&
    !busy &&
    !panMode
  const sessionId = frame?.sessionId
  const sendInput = useCallback(
    (input: SoftwareInput) => {
      if (sessionId) void command({ operation: 'input', input }, sessionId)
    },
    [command, sessionId],
  )
  const hasApps = hasRunningSoftware(state)
  useEffect(() => {
    drag.current = undefined
  }, [target, zoom, interactive])
  useEffect(() => {
    const point = activeAction?.point
    if (
      !activeAction ||
      !point ||
      !frame ||
      point.x < 0 ||
      point.x > frame.width ||
      point.y < 0 ||
      point.y > frame.height
    ) {
      return
    }
    if (lastRippleId.current === activeAction.id) return
    lastRippleId.current = activeAction.id
    setRipple({
      leftPct: (point.x / frame.width) * 100,
      topPct: (point.y / frame.height) * 100,
      label: activeAction.title,
    })
    const timer = window.setTimeout(() => setRipple(null), 650)
    return () => window.clearTimeout(timer)
  }, [activeAction, frame])
  useEffect(() => {
    const element = image.current
    if (!element || !interactive || !frame) return
    const wheel = (event: WheelEvent): void => {
      if (
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        !event.deltaY ||
        !hasPixels(element, frame)
      )
        return
      const bounds = element.getBoundingClientRect()
      if (!bounds.width || !bounds.height) return
      event.preventDefault()
      const [x, y] = framePoint(event, bounds, frame)
      sendInput({
        kind: 'wheel',
        windowId: frame.windowId,
        x,
        y,
        delta: event.deltaY < 0 ? 120 : -120,
      })
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [interactive, frame, sendInput])
  const release = (event: PointerEvent<HTMLImageElement>): void => {
    const gesture = drag.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    drag.current = undefined
    if (!frame || !interactive || gesture.target !== target) return
    const bounds = event.currentTarget.getBoundingClientRect()
    if (
      bounds.x !== gesture.bounds.x ||
      bounds.y !== gesture.bounds.y ||
      bounds.width !== gesture.bounds.width ||
      bounds.height !== gesture.bounds.height
    )
      return
    const end = framePoint(event, bounds, frame)
    const moved =
      Math.abs(event.clientX - gesture.origin[0]) + Math.abs(event.clientY - gesture.origin[1]) > 3
    sendInput({
      kind: 'click',
      windowId: frame.windowId,
      x: gesture.start[0],
      y: gesture.start[1],
      button: gesture.button,
      ...(moved ? { path: [...gesture.path, end] } : {}),
    })
  }

  const keyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (!frame || !interactive) return
    if (
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      composing.current ||
      event.nativeEvent.isComposing ||
      event.key === 'Process' ||
      event.keyCode === 229
    )
      return
    if (
      ![
        'Enter',
        'Escape',
        'Tab',
        'Backspace',
        'Delete',
        'ArrowLeft',
        'ArrowUp',
        'ArrowRight',
        'ArrowDown',
        ' ',
      ].includes(event.key)
    )
      return
    event.preventDefault()
    event.stopPropagation()
    sendInput({
      kind: 'key',
      windowId: frame.windowId,
      key: (event.key === ' ' ? 'Space' : event.key) as SoftwareKey,
    })
  }

  const controlTone =
    state?.control === 'user'
      ? 'user'
      : state?.control === 'pending' || (state?.inFlight ?? 0) > 0
        ? 'busy'
        : 'idle'

  return (
    <div
      ref={canvasRef}
      className={`software-workspace__canvas${frame ? ' software-workspace__canvas--has-frame' : ''}${compactMonitor ? ' software-workspace__canvas--monitor' : ''}${interactive ? ' software-workspace__canvas--interactive' : ''}`}
      data-control={controlTone}
    >
      {frame && interactive && (
        <textarea
          ref={imeRef}
          className="software-workspace__ime-proxy"
          aria-label="软件键盘输入"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          tabIndex={-1}
          style={{ left: imePos.left, top: imePos.top }}
          onCompositionStart={() => {
            composing.current = true
          }}
          onCompositionEnd={(event) => {
            composing.current = false
            const text = event.currentTarget.value || event.data
            event.currentTarget.value = ''
            if (frame && interactive && text) {
              sendInput({ kind: 'text', windowId: frame.windowId, text })
            }
          }}
          onChange={(event) => {
            if (composing.current) return
            const text = event.currentTarget.value
            if (!text) return
            event.currentTarget.value = ''
            if (frame && interactive) {
              sendInput({ kind: 'text', windowId: frame.windowId, text })
            }
          }}
          onPaste={(event) => {
            const text = event.clipboardData.getData('text/plain')
            if (text && frame && interactive) {
              event.preventDefault()
              event.currentTarget.value = ''
              sendInput({ kind: 'text', windowId: frame.windowId, text })
            }
          }}
          onKeyDown={keyDown}
        />
      )}
      {frame?.dialog && (
        <div className="software-workspace__dialog-badge">软件正在等待对话框操作</div>
      )}
      <div
        ref={viewportRef}
        className={`software-workspace__viewport${panMode ? ' software-workspace__viewport--pan' : ''}${navigation.panning ? ' software-workspace__viewport--panning' : ''}`}
        role="region"
        aria-label="软件画面视口"
        onPointerDownCapture={navigation.startPan}
        onPointerMove={navigation.movePan}
        onPointerUp={navigation.endPan}
        onPointerCancel={navigation.endPan}
        onLostPointerCapture={navigation.endPan}
        tabIndex={frame && zoom !== 'fit' ? 0 : undefined}
      >
        <div
          className={`software-workspace__stage${zoom === 'fit' ? ' software-workspace__stage--fit' : ''}${frame?.mode === 'window' && !frame.dialog ? ' software-workspace__stage--window' : ''}`}
        >
          {frame ? (
            <div className="software-workspace__frame-shell" data-control={controlTone}>
              <img
                key={`${frame.sessionId}:${frame.windowId}:${frame.mode}`}
                ref={image}
                src={softwareFrameSource(frame)}
                alt={`${frame.title || '软件窗口'}的当前画面`}
                width={frame.width}
                height={frame.height}
                style={
                  {
                    '--software-image-width': `${frame.width * (zoom === 'fit' ? 1 : zoom)}px`,
                    '--software-image-aspect': frame.width / frame.height,
                  } as CSSProperties
                }
                draggable={false}
                tabIndex={interactive ? 0 : -1}
                onFocus={() => {
                  if (interactive) imeRef.current?.focus({ preventScroll: true })
                }}
                onKeyDown={keyDown}
                onContextMenu={(event) => {
                  if (interactive) event.preventDefault()
                }}
                onPointerDown={(event) => {
                  if (
                    !interactive ||
                    !target ||
                    drag.current ||
                    (event.button !== 0 && event.button !== 2) ||
                    !hasPixels(event.currentTarget, frame)
                  )
                    return
                  const bounds = event.currentTarget.getBoundingClientRect()
                  if (!bounds.width || !bounds.height) return
                  event.preventDefault()
                  const canvasBounds = canvasRef.current?.getBoundingClientRect()
                  if (canvasBounds) {
                    setImePos({
                      left: Math.max(
                        8,
                        Math.min(canvasBounds.width - 24, event.clientX - canvasBounds.left),
                      ),
                      top: Math.max(
                        8,
                        Math.min(canvasBounds.height - 24, event.clientY - canvasBounds.top),
                      ),
                    })
                  }
                  imeRef.current?.focus({ preventScroll: true })
                  event.currentTarget.setPointerCapture(event.pointerId)
                  drag.current = {
                    target,
                    pointerId: event.pointerId,
                    bounds,
                    origin: [event.clientX, event.clientY],
                    start: framePoint(event, bounds, frame),
                    path: [],
                    button: event.button === 2 ? 'right' : 'left',
                  }
                }}
                onPointerMove={(event) => {
                  const gesture = drag.current
                  if (
                    interactive &&
                    gesture?.pointerId === event.pointerId &&
                    gesture.target === target
                  )
                    gesture.path.push(framePoint(event, gesture.bounds, frame))
                }}
                onPointerUp={release}
                onPointerCancel={(event) => {
                  if (drag.current?.pointerId === event.pointerId) drag.current = undefined
                }}
                onLostPointerCapture={(event) => {
                  if (drag.current?.pointerId === event.pointerId) drag.current = undefined
                }}
              />
              {ripple && (
                <div
                  className="software-workspace__action-ripple"
                  style={{ left: `${ripple.leftPct}%`, top: `${ripple.topPct}%` }}
                  aria-hidden="true"
                >
                  <span className="software-workspace__action-ripple-ring" />
                  <span className="software-workspace__action-ripple-label">{ripple.label}</span>
                </div>
              )}
            </div>
          ) : (
            <div className="software-workspace__empty">
              <div className="software-workspace__empty-emblem" aria-hidden="true">
                {hasApps || state?.state === 'starting' ? (
                  <LoaderCircle size={20} strokeWidth={1.6} className="software-workspace__spin" />
                ) : (
                  <div className="software-workspace__wire-window">
                    <div className="software-workspace__wire-bar">
                      <span />
                      <span />
                      <span />
                    </div>
                    <div className="software-workspace__wire-body">
                      <div className="software-workspace__wire-side" />
                      <div className="software-workspace__wire-main" />
                    </div>
                  </div>
                )}
              </div>
              <h3>
                {!available
                  ? '从一个对话开始'
                  : hasApps
                    ? '正在准备软件画面'
                    : state?.state === 'stopped'
                      ? '工作区已结束'
                      : '独立的后台软件视口'}
              </h3>
              <p>
                {!available
                  ? '打开项目对话后，可以在这里启动和观察软件。'
                  : hasApps
                    ? '首次启动可能需要一点时间，启动对话框也会显示在这里。'
                    : '在隔离桌面中运行外部软件，实时观察画面并随时接管键鼠，不干扰主桌面。'}
              </p>
              {!hasApps && available && (
                <button type="button" className="software-workspace__primary" onClick={onLaunch}>
                  <Plus size={13} />
                  启动软件
                </button>
              )}
            </div>
          )}
        </div>
      </div>
      {overlay}
    </div>
  )
}
