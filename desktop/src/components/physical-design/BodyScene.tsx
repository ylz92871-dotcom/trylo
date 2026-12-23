import { Box, Layers, Minus, Plus, RotateCcw, Route, ScanSearch } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Floor } from './scene-floor'
import { RouteGround, RouteLabels } from './scene-route'
import { projectTrace, traceSample, type TraceInput } from './scene-trace'
import { TraceLayer, TraceLegend } from './scene-traces'
import { sceneParts, type Part, type SceneInput } from './scene-geometry'
import {
  cameraFor,
  DEFAULT_VIEW,
  DETAIL_VIEW,
  visibleFaces,
  zoomAt,
  type Orbit,
  type Projection,
  type Viewport,
} from './scene-projection'
import type { SceneRenderer } from './scene-renderer'

interface MeasuredGeometry {
  parts: Part[]
  project: (size: Viewport, view: Orbit) => Projection
}

function brightness(part: Part, index: number) {
  if (part.round && part.rotation) {
    return index >= 16 ? 1.14 : 0.86 + 0.12 * Math.cos(index * Math.PI / 8)
  }
  return [0.78, 0.78, 0.93, 0.93, 0.72, 1.14][index]
}

function Geometry({ camera, parts }: { camera: Projection; parts: Part[] }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const [active, setActive] = useState<SceneRenderer>()
  useEffect(() => {
    if (!window.WebGL2RenderingContext) return
    const canvas = ref.current!
    let closed = false
    let renderer: SceneRenderer | undefined
    const fallback = () => {
      renderer?.dispose()
      renderer = undefined
      if (!closed) setActive(undefined)
    }
    canvas.addEventListener('webglcontextlost', fallback)
    void import('./scene-renderer')
      .then(({ createRenderer }) => {
        if (closed) return
        const gl = canvas.getContext('webgl2', { alpha: true, antialias: true })
        if (!gl) return
        renderer = createRenderer(canvas, gl)
        setActive(renderer)
      })
      .catch(fallback)
    return () => {
      closed = true
      canvas.removeEventListener('webglcontextlost', fallback)
      renderer?.dispose()
    }
  }, [])
  useLayoutEffect(() => {
    active?.draw(parts, camera)
  }, [active, parts, camera])
  return (
    <>
      <canvas
        ref={ref}
        hidden={!active}
        className="physical-scene__layer physical-scene__model"
        aria-hidden="true"
      />
      {!active && (
        <svg className="physical-scene__layer physical-scene__model" aria-hidden="true">
          {visibleFaces(parts, camera).map(({ part, index, points }) => (
            <polygon
              key={part.id + ':' + index}
              data-part={part.id}
              points={points}
              fill={'var(--scene-' + part.finish + ')'}
              style={{ filter: 'brightness(' + brightness(part, index) + ')' }}
            />
          ))}
        </svg>
      )}
    </>
  )
}

function rotate(view: Orbit, dx: number, dy: number) {
  return {
    ...view,
    turn: view.turn + dx,
    elevation: Math.max(0.12, Math.min(1.5, view.elevation + dy)),
  }
}

export function BodyScene(input: SceneInput & TraceInput & { geometry?: MeasuredGeometry }) {
  const ref = useRef<HTMLDivElement>(null)
  const drag = useRef<{ id: number; x: number; y: number; initial: Orbit }>()
  const [size, setSize] = useState<Viewport | null>(() =>
    typeof ResizeObserver === 'undefined' ? { width: 680, height: 295 } : null,
  )
  const whole = useState(DEFAULT_VIEW)
  const detail = useState(DETAIL_VIEW)
  const [inspect, setInspect] = useState(false)
  const assembled = !!(input.geometry || input.body)
  const [view, setView] = inspect && assembled ? detail : whole
  const reset = () => setView(view.detail ? DETAIL_VIEW : DEFAULT_VIEW)
  const [reference, setReference] = useState(true)
  const [tracing, setTracing] = useState(false)
  const camera = size && (input.geometry?.project(size, view) ?? cameraFor(input, size, view))
  const model = input.geometry?.parts
  const parts = model
    ? reference ? model : model.filter(part => !part.reference)
    : sceneParts(input, reference)
  const sample = traceSample(input, assembled)
  const trace = tracing && sample && camera ? projectTrace(sample, camera) : null
  const scale = camera?.scale ?? 1
  const unit = 10 ** Math.floor(Math.log10(64 / scale))
  const length = unit * (unit * scale <= 12.8 ? 5 : unit * scale <= 32 ? 2 : 1)
  const state = !assembled ? '任务布局' : input.frame ? '仿真回放' : '初始装配，未回放'
  useLayoutEffect(() => {
    const el = ref.current!
    function measure() {
      const { clientWidth: width, clientHeight: height } = el
      if (width && height) setSize({ width, height })
      else if (typeof ResizeObserver !== 'undefined') setSize(null)
    }
    function zoom(event: WheelEvent) {
      if (event.ctrlKey || event.metaKey) return
      event.preventDefault()
      const rect = el.getBoundingClientRect()
      const x = rect.width ? (event.clientX - rect.left) / rect.width - 0.5 : 0
      const y = rect.height ? (event.clientY - rect.top) / rect.height - 0.5 : 0
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : 1)
      setView((last) => zoomAt(last, Math.exp(-delta * 0.0015), x, y))
    }
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(el)
    el.addEventListener('wheel', zoom, { passive: false })
    return () => {
      observer?.disconnect()
      el.removeEventListener('wheel', zoom)
    }
  }, [setView])

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    switch (event.key) {
      case 'ArrowLeft':
        setView(rotate(view, -0.12, 0))
        break
      case 'ArrowRight':
        setView(rotate(view, 0.12, 0))
        break
      case 'ArrowUp':
        setView(rotate(view, 0, 0.09))
        break
      case 'ArrowDown':
        setView(rotate(view, 0, -0.09))
        break
      case '=':
      case '+':
        setView(zoomAt(view, 1.2))
        break
      case '-':
        setView(zoomAt(view, 1 / 1.2))
        break
      case 'Home':
        reset()
        break
      default:
        return
    }
    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <div className="physical-scene">
      <div
        ref={ref}
        className="physical-scene__view"
        tabIndex={0}
        role="group"
        aria-label={'仿真视图，' + state + '。拖动或用方向键旋转，滚轮或加减键缩放，Home 复位'}
        onKeyDown={onKeyDown}
        onPointerDown={(e) => {
          if (e.button !== 0 || !e.isPrimary) return
          e.currentTarget.setPointerCapture(e.pointerId)
          drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, initial: view }
        }}
        onPointerMove={(e) => {
          const start = drag.current
          if (!start || start.id !== e.pointerId) return
          setView(rotate(start.initial, (start.x - e.clientX) / 130, (e.clientY - start.y) / 150))
        }}
        onLostPointerCapture={() => {
          drag.current = undefined
        }}
      >
        {camera && <Floor camera={camera} input={input} showBlock={assembled} />}
        {camera && <RouteGround camera={camera} task={input.task} />}
        {camera && <Geometry camera={camera} parts={parts} />}
        {camera && !assembled && <RouteLabels camera={camera} task={input.task} />}
        {trace && <TraceLayer trace={trace} />}
      </div>
      {trace ? (
        <TraceLegend trace={trace} />
      ) : camera && (
        <div className="physical-scene__scale" style={{ width: length * scale }}>
          <span>{Number(length.toPrecision(3))} mm</span>
        </div>
      )}
      <div className="physical-scene__controls" role="group" aria-label="视角控制">
        {assembled && (
          <>
            <button
              type="button"
              aria-pressed={!view.detail}
              title="全机"
              aria-label="全机"
              onClick={() => setInspect(false)}
            >
              <Box size={15} aria-hidden />
            </button>
            <button
              type="button"
              aria-pressed={view.detail}
              title="夹爪与工件"
              aria-label="夹爪与工件"
              onClick={() => setInspect(true)}
            >
              <ScanSearch size={15} aria-hidden />
            </button>
            <button
              type="button"
              className="physical-scene__references"
              aria-pressed={reference}
              title={(reference ? '隐藏' : '显示') + '参考结构 · 导轨、支承与装饰不参与仿真'}
              aria-label="参考结构，不参与仿真"
              onClick={() => setReference((value) => !value)}
            >
              <Layers size={15} aria-hidden />
              <span>参考件</span>
            </button>
            {sample && (
              <button
                type="button"
                className="physical-scene__trajectory"
                aria-pressed={tracing}
                title={(tracing ? '隐藏' : '显示') + '运动轨迹 · 工具中心与工件已走过的路径'}
                aria-label="运动轨迹"
                onClick={() => setTracing((value) => !value)}
              >
                <Route size={15} aria-hidden />
                <span>轨迹</span>
              </button>
            )}
          </>
        )}
        <button
          type="button"
          aria-label="缩小"
          title="缩小"
          onClick={() => setView(zoomAt(view, 0.8))}
        >
          <Minus size={15} aria-hidden />
        </button>
        <button
          type="button"
          aria-label="放大"
          title="放大"
          onClick={() => setView(zoomAt(view, 1.25))}
        >
          <Plus size={15} aria-hidden />
        </button>
        <button type="button" aria-label="复位视角" title="复位视角 (Home)" onClick={reset}>
          <RotateCcw size={15} aria-hidden />
        </button>
      </div>
    </div>
  )
}
