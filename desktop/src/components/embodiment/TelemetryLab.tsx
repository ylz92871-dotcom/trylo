/**
 * Manifest-driven telemetry workbench.
 *
 * Charts, channels, labels, units, roles and bookmarks all come from the
 * `telemetry-lab` view of a `PresentationManifest`; no task, joint, body or
 * contact channel is named here. A channel the replay does not carry is shown
 * as missing rather than filled with invented zeroes.
 *
 * The parent owns the single clock. This component renders `frameIndex` and
 * sends every pointer, bookmark and keyboard gesture through one `onSeek`.
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { ChevronLeft, ChevronRight, SkipBack, SkipForward } from 'lucide-react'
import { ReplayValidationError, type ReplayReader } from './replay-loader'
import type {
  ManifestBookmarkV1,
  ManifestSeverity,
  TelemetryChart,
  TelemetryLabView,
  TelemetrySeriesRef,
} from './types'

const NARROW_WIDTH = 560
const W = 1000
const H = 180
const PAD = 8
const MAX_POINTS = 600

const TYPE_LABEL: Record<TelemetryChart['type'], string> = {
  timeseries: '时间序列',
  'phase-plane': '相平面',
  'contact-timeline': '接触时序',
  'bar-summary': '汇总对比',
}

const SEVERITY_LABEL: Record<ManifestSeverity, string> = {
  info: '信息',
  warn: '警告',
  fail: '失败',
  pass: '通过',
}

export interface TelemetryLabProps {
  view: TelemetryLabView
  /** Replay opened for `view.runId`; null while the host is loading. */
  replay?: ReplayReader | null
  /** Earlier iteration, aligned by normalized progress rather than wall time. */
  compareReplay?: ReplayReader | null
  frameIndex: number
  /** The only clock handoff; the session owner applies it to all views. */
  onSeek: (frameIndex: number) => void
  bookmarks?: readonly ManifestBookmarkV1[]
  status?: 'loading' | 'error' | 'ready'
  statusMessage?: string
  /** Known container width; production measures the element instead. */
  width?: number
  className?: string
}

interface ChannelRead {
  values: Float32Array | null
  reason?: string
}

interface ResolvedSeries {
  ref: TelemetrySeriesRef
  values: Float32Array | null
  reason?: string
  compare: Float32Array | null
  compareKnown: boolean
}

interface ResolvedChart {
  chart: TelemetryChart
  series: ResolvedSeries[]
  xValues: Float32Array | null
  compareXValues: Float32Array | null
  times: Float32Array | null
  frameCount: number
  compareFrameCount: number
  sampleHz: number
  state: 'ready' | 'partial' | 'unavailable'
  reason?: string
}

interface Point {
  x: number
  y: number
}

interface SceneLine {
  path: string
  series: number
  compare: boolean
}

interface SceneRect {
  x: number
  y: number
  width: number
  height: number
  series: number
  compare: boolean
}

interface ScenePoint {
  x: number
  y: number
  series: number
}

interface SceneZero {
  x1: number
  y1: number
  x2: number
  y2: number
}

interface ChartScene {
  grid: string
  lines: SceneLine[]
  rects: SceneRect[]
  points: ScenePoint[]
  zeros: SceneZero[]
}

interface LegendRow {
  ref: TelemetrySeriesRef
  value: number | undefined
  compare: number | null | undefined
}

interface ContactRun {
  first: number
  last: number
}

interface Summary {
  value: number
  index: number
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value))
}

function finite(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function frameAt(index: number, count: number): number {
  if (count <= 0) return 0
  return clamp(Number.isFinite(index) ? Math.round(index) : 0, 0, count - 1)
}

function progressAt(index: number, count: number): number {
  return count > 1 ? index / (count - 1) : 0
}

function xFraction(times: Float32Array | null, index: number, count: number): number {
  if (times === null || times.length !== count || count < 2) return progressAt(index, count)
  const start = times[0] ?? 0
  const span = (times[count - 1] ?? 0) - start
  return span > 0 ? ((times[index] ?? start) - start) / span : progressAt(index, count)
}

function sampleIndices(count: number, limit = MAX_POINTS): number[] {
  if (count <= 0) return []
  if (count <= limit) return Array.from({ length: count }, (_, index) => index)
  const indices: number[] = []
  for (let step = 0; step < limit; step += 1) {
    const index = Math.round((step * (count - 1)) / (limit - 1))
    if (indices.at(-1) !== index) indices.push(index)
  }
  if (indices.at(-1) !== count - 1) indices.push(count - 1)
  return indices
}

function extent(values: readonly (number | undefined)[], includeZero: boolean): [number, number] {
  let minimum = Infinity
  let maximum = -Infinity
  for (const value of values) {
    if (!finite(value)) continue
    minimum = Math.min(minimum, value)
    maximum = Math.max(maximum, value)
  }
  if (includeZero) {
    minimum = Math.min(minimum, 0)
    maximum = Math.max(maximum, 0)
  }
  if (!finite(minimum) || !finite(maximum)) return [0, 1]
  if (minimum === maximum) {
    const padding = Math.abs(minimum) >= 1 ? Math.abs(minimum) * 0.1 : 0.5
    return [minimum - padding, maximum + padding]
  }
  return [minimum, maximum]
}

function plotX(fraction: number): number {
  return PAD + fraction * (W - PAD * 2)
}

function plotY(fraction: number): number {
  return PAD + fraction * (H - PAD * 2)
}

function scaleX(value: number, minimum: number, maximum: number): number {
  return minimum === maximum ? W / 2 : plotX((value - minimum) / (maximum - minimum))
}

function scaleY(value: number, minimum: number, maximum: number): number {
  return minimum === maximum ? H / 2 : plotY((maximum - value) / (maximum - minimum))
}

function pathOf(points: readonly Point[]): string {
  let path = ''
  let open = false
  for (const point of points) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      open = false
      continue
    }
    path += `${open ? 'L' : 'M'}${point.x.toFixed(2)} ${point.y.toFixed(2)}`
    open = true
  }
  return path
}

function seriesPath(
  values: Float32Array | null,
  xAt: (index: number) => number,
  yMinimum: number,
  yMaximum: number,
): string {
  if (values === null) return ''
  return pathOf(
    sampleIndices(values.length).map((index) => ({
      x: xAt(index),
      y: scaleY(values[index] ?? Number.NaN, yMinimum, yMaximum),
    })),
  )
}

function numberText(value: number | undefined): string {
  if (!finite(value)) return '—'
  const magnitude = Math.abs(value)
  const digits = magnitude >= 100 ? 1 : magnitude >= 1 ? 2 : 3
  const text = value.toFixed(digits)
  return /^-0(?:\.0+)?$/.test(text) ? text.slice(1) : text
}

function timeText(value: number | undefined): string {
  return finite(value) ? value.toFixed(3) : '—'
}

function peerIndex(index: number, count: number, otherCount: number): number {
  if (otherCount <= 0 || count <= 1) return 0
  return clamp(Math.round(progressAt(index, count) * (otherCount - 1)), 0, otherCount - 1)
}

function valueAt(values: Float32Array | null, index: number): number | undefined {
  const value = values?.[index]
  return finite(value) ? value : undefined
}

function shortLabel(label: string): string {
  const trimmed = label.trim()
  if (trimmed.length <= 10) return trimmed
  const head = trimmed.split(/[（(·:：/\s]/)[0]?.trim()
  return head !== undefined && head.length > 0 && head.length <= 10
    ? head
    : `${trimmed.slice(0, 9)}…`
}

function readTimes(reader: ReplayReader | null): Float32Array | null {
  if (reader === null || reader.frameCount === 0) return null
  try {
    const times = new Float32Array(reader.frameCount)
    for (let index = 0; index < reader.frameCount; index += 1) times[index] = reader.timeAt(index)
    return times
  } catch (error) {
    if (error instanceof ReplayValidationError) return null
    throw error
  }
}

function readChannel(reader: ReplayReader, channel: string): ChannelRead {
  try {
    const values = reader.readSeries(channel)
    return values.length === reader.frameCount
      ? { values }
      : { values: null, reason: `通道 ${channel} 的帧数不匹配` }
  } catch (error) {
    if (error instanceof ReplayValidationError) {
      return {
        values: null,
        reason:
          error.code === 'unknown_channel'
            ? `缺失通道 ${channel}`
            : `通道 ${channel} 不可读（${error.code}）`,
      }
    }
    throw error
  }
}

function nearestIndexAtTime(reader: ReplayReader, time: number): number {
  let index = reader.indexAtTime(time)
  const next = Math.min(index + 1, reader.frameCount - 1)
  if (next !== index && Math.abs(reader.timeAt(next) - time) < Math.abs(reader.timeAt(index) - time)) {
    index = next
  }
  return index
}

function resolveCharts(
  view: TelemetryLabView,
  reader: ReplayReader | null,
  compare: ReplayReader | null,
  fallback: string,
): ResolvedChart[] {
  const times = readTimes(reader)
  return view.charts.map((chart) => {
    const emptySeries = chart.series.map((ref) => ({
      ref,
      values: null,
      compare: null,
      compareKnown: false,
    }))
    if (reader === null || reader.frameCount === 0) {
      return {
        chart,
        series: emptySeries,
        xValues: null,
        compareXValues: null,
        times,
        frameCount: reader?.frameCount ?? 0,
        compareFrameCount: compare?.frameCount ?? 0,
        sampleHz: reader?.sampleHz ?? 0,
        state: 'unavailable' as const,
        reason: fallback,
      }
    }

    const series: ResolvedSeries[] = chart.series.map((ref) => {
      const primary = readChannel(reader, ref.channel)
      const previous = compare === null ? undefined : readChannel(compare, ref.channel)
      return {
        ref,
        values: primary.values,
        ...(primary.reason === undefined ? {} : { reason: primary.reason }),
        compare: previous?.values ?? null,
        compareKnown: previous !== undefined,
      }
    })
    const missing = series.filter((entry) => entry.values === null)
    const missingCompare = series.filter((entry) => entry.compareKnown && entry.compare === null)
    let xValues: Float32Array | null = null
    let compareXValues: Float32Array | null = null
    if (chart.type === 'phase-plane' && chart.xChannel !== undefined) {
      xValues = readChannel(reader, chart.xChannel).values
      if (compare !== null) compareXValues = readChannel(compare, chart.xChannel).values
    }

    const reasons = [
      ...missing.map((entry) => entry.reason ?? `缺失通道 ${entry.ref.channel}`),
      ...missingCompare.map((entry) => entry.reason ?? `缺失通道 ${entry.ref.channel}`),
    ]
    let state: ResolvedChart['state'] = reasons.length === 0 ? 'ready' : 'partial'
    let reason: string | undefined = reasons.length > 0 ? reasons.join('；') : undefined
    if (missing.length === series.length) {
      state = 'unavailable'
      reason = reasons[0] ?? fallback
    } else if (chart.type === 'phase-plane' && xValues === null) {
      state = 'unavailable'
      reason = chart.xChannel === undefined ? '相平面缺少 xChannel' : `缺失 x 通道 ${chart.xChannel}`
    } else if (chart.type === 'phase-plane' && compareXValues === null && compare !== null) {
      state = 'partial'
      reason = `对比轮次缺失 x 通道 ${chart.xChannel}`
    }
    return {
      chart,
      series,
      xValues,
      compareXValues,
      times,
      frameCount: reader.frameCount,
      compareFrameCount: compare?.frameCount ?? 0,
      sampleHz: reader.sampleHz,
      state,
      ...(reason === undefined ? {} : { reason }),
    }
  })
}

function useMeasuredWidth(ref: RefObject<HTMLElement>): number {
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const element = ref.current
    if (element === null) return
    const measure = (): void => {
      const next = element.getBoundingClientRect().width
      setWidth((current) => (Math.abs(current - next) > 0.5 ? next : current))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (entry !== undefined) setWidth(entry.contentRect.width)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref])
  return width
}

function seekByKey(
  event: KeyboardEvent<HTMLElement>,
  index: number,
  count: number,
  onSeek: (frameIndex: number) => void,
): void {
  if (event.altKey || event.ctrlKey || event.metaKey || count <= 0) return
  const last = count - 1
  let next: number | undefined
  switch (event.key) {
    case 'Home': next = 0; break
    case 'End': next = last; break
    case 'ArrowLeft':
    case 'ArrowDown': next = index - 1; break
    case 'ArrowRight':
    case 'ArrowUp': next = index + 1; break
    default: return
  }
  event.preventDefault()
  event.stopPropagation()
  onSeek(clamp(next, 0, last))
}

function pointerFraction(event: PointerEvent<HTMLDivElement>): [number, number] | null {
  const box = event.currentTarget.getBoundingClientRect()
  if (box.width <= 0 || box.height <= 0) return null
  return [
    clamp((event.clientX - box.left) / box.width, 0, 1),
    clamp((event.clientY - box.top) / box.height, 0, 1),
  ]
}

function PlotSlider({
  chartId,
  title,
  index,
  count,
  valueText,
  onSeek,
  onLocate,
  describedBy,
  children,
}: {
  chartId: string
  title: string
  index: number
  count: number
  valueText: string
  onSeek: (frameIndex: number) => void
  onLocate: (fractionX: number, fractionY: number) => void
  describedBy: string
  children: ReactNode
}) {
  const disabled = count <= 0
  const locate = (event: PointerEvent<HTMLDivElement>): void => {
    const fraction = pointerFraction(event)
    if (fraction !== null) onLocate(fraction[0], fraction[1])
  }
  return (
    <div
      className="embodiment-chart__plot"
      role="slider"
      aria-label={`${title} 时间轴`}
      aria-valuemin={0}
      aria-valuemax={Math.max(0, count - 1)}
      aria-valuenow={disabled ? 0 : index}
      aria-valuetext={valueText}
      aria-describedby={describedBy}
      aria-disabled={disabled}
      tabIndex={disabled ? -1 : 0}
      data-testid={`plot-${chartId}`}
      onKeyDown={(event) => seekByKey(event, index, count, onSeek)}
      onPointerDown={(event) => {
        if (disabled || event.button !== 0 || event.isPrimary === false) return
        event.currentTarget.focus({ preventScroll: true })
        event.currentTarget.setPointerCapture?.(event.pointerId)
        locate(event)
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture?.(event.pointerId)) locate(event)
      }}
    >
      {children}
    </div>
  )
}

function Legend({
  rows,
  narrow,
  testId,
}: {
  rows: readonly LegendRow[]
  narrow: boolean
  testId: string
}) {
  return (
    <ul className="embodiment-chart__legend" data-compact={narrow} data-testid={testId}>
      {rows.map((row, index) => (
        <li
          key={`${row.ref.channel}-${index}`}
          className="embodiment-chart__legend-row"
          data-series-index={index}
          data-missing={row.value === undefined}
          data-compare={row.compare !== undefined}
        >
          <span className="embodiment-chart__swatch" aria-hidden />
          <span className="embodiment-chart__legend-label" title={row.ref.label}>
            {narrow ? shortLabel(row.ref.label) : row.ref.label}
          </span>
          <span className="embodiment-chart__legend-value" data-testid={`${testId}-value-${index}`}>
            {numberText(row.value)}
            {row.ref.unit !== undefined && <span className="embodiment-chart__unit">{row.ref.unit}</span>}
          </span>
          {row.compare !== undefined && (
            <span
              className="embodiment-chart__legend-compare"
              data-testid={`${testId}-compare-${index}`}
            >
              前 {row.compare === null ? '—' : numberText(row.compare)}
            </span>
          )}
        </li>
      ))}
    </ul>
  )
}

function ChartShell({
  chart,
  state,
  reason,
  legend,
  children,
  footer,
  testId,
}: {
  chart: TelemetryChart
  state: ResolvedChart['state']
  reason?: string
  legend: ReactNode
  children?: ReactNode
  footer?: ReactNode
  testId: string
}) {
  return (
    <section
      className="embodiment-chart"
      data-chart-id={chart.id}
      data-chart-type={chart.type}
      data-state={state}
      aria-label={`${chart.title}（${TYPE_LABEL[chart.type]}）`}
      data-testid={testId}
    >
      <header className="embodiment-chart__head">
        <h3 className="embodiment-chart__title" title={chart.title}>{chart.title}</h3>
        <span className="embodiment-chart__kind">{TYPE_LABEL[chart.type]}</span>
      </header>
      {legend}
      {state === 'unavailable' ? (
        <div className="embodiment-chart__empty" role="status" data-testid={`${testId}-empty`}>
          {reason ?? '该图表没有可绘制的真实通道。'}
        </div>
      ) : (
        <>
          {state === 'partial' && reason !== undefined && (
            <p className="embodiment-chart__note" role="status">{reason}</p>
          )}
          {children}
          {footer}
        </>
      )}
    </section>
  )
}

function SvgScene({ scene, playhead, testId }: { scene: ChartScene; playhead?: number; testId?: string }) {
  return (
    <>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden focusable="false">
        {scene.grid !== '' && <path className="embodiment-chart__grid" d={scene.grid} />}
        {scene.zeros.map((zero, index) => (
          <line
            key={`zero-${index}`}
            className="embodiment-chart__zero"
            x1={zero.x1}
            y1={zero.y1}
            x2={zero.x2}
            y2={zero.y2}
          />
        ))}
        {scene.rects.map((rect, index) => (
          <rect
            key={`rect-${index}`}
            className="embodiment-chart__contact"
            data-series-index={rect.series}
            data-compare={rect.compare ? 'true' : undefined}
            x={rect.x}
            y={rect.y}
            width={rect.width}
            height={rect.height}
          />
        ))}
        {scene.lines.map((line, index) => (
          <path
            key={`line-${index}`}
            className="embodiment-chart__line"
            data-series-index={line.series}
            data-compare={line.compare ? 'true' : undefined}
            d={line.path}
          />
        ))}
        {scene.points.map((point, index) => (
          <circle
            key={`point-${index}`}
            className="embodiment-chart__point"
            data-series-index={point.series}
            data-testid={`phase-point-${point.series}`}
            cx={point.x}
            cy={point.y}
            r={5}
          />
        ))}
      </svg>
      {playhead !== undefined && (
        <span
          className="embodiment-chart__playhead"
          style={{ left: `${playhead * 100}%` }}
          data-testid={testId === undefined ? undefined : `${testId}-playhead`}
        />
      )}
    </>
  )
}

function rowsFor(
  data: ResolvedChart,
  index: number,
): LegendRow[] {
  const peer =
    data.compareFrameCount > 0 ? peerIndex(index, data.frameCount, data.compareFrameCount) : undefined
  return data.series.map((entry) => ({
    ref: entry.ref,
    value: valueAt(entry.values, index),
    compare: entry.compareKnown
      ? peer === undefined
        ? null
        : (valueAt(entry.compare, peer) ?? null)
      : undefined,
  }))
}

function readingText(data: ResolvedChart, rows: readonly LegendRow[], index: number): string {
  return `${timeText(valueAt(data.times, index))} 秒，${rows
    .map((row) => `${row.ref.label} ${numberText(row.value)} ${row.ref.unit ?? ''}`.trim())
    .join('，')}`
}

function TimeseriesChart({
  data,
  index,
  narrow,
  seekFraction,
  seekIndex,
  testId,
  guidance,
}: {
  data: ResolvedChart
  index: number
  narrow: boolean
  seekFraction: (fraction: number) => void
  seekIndex: (frameIndex: number) => void
  testId: string
  guidance: string
}) {
  const scene = useMemo<ChartScene>(() => {
    const includeZero = data.chart.zeroLine !== false
    const all: number[] = []
    for (const entry of data.series) {
      if (entry.values !== null) all.push(...entry.values)
      if (entry.compare !== null) all.push(...entry.compare)
    }
    const [minimum, maximum] = extent(all, includeZero)
    const xAt = (at: number, count: number): number => plotX(xFraction(data.times, at, count))
    const lines: SceneLine[] = []
    data.series.forEach((entry, seriesIndex) => {
      if (entry.values !== null) {
        lines.push({ path: seriesPath(entry.values, (at) => xAt(at, data.frameCount), minimum, maximum), series: seriesIndex, compare: false })
      }
      if (entry.compare !== null) {
        lines.push({
          path: seriesPath(entry.compare, (at) => plotX(progressAt(at, entry.compare?.length ?? 1)), minimum, maximum),
          series: seriesIndex,
          compare: true,
        })
      }
    })
    return {
      grid: [0.25, 0.5, 0.75]
        .map((tick) => `M0 ${plotY(tick)}H${W}M${plotX(tick)} 0V${H}`)
        .join(''),
      lines,
      rects: [],
      points: [],
      zeros: includeZero ? [{ x1: 0, y1: scaleY(0, minimum, maximum), x2: W, y2: scaleY(0, minimum, maximum) }] : [],
    }
  }, [data])

  const rows = useMemo(() => rowsFor(data, index), [data, index])
  const ticks = [0, 0.25, 0.5, 0.75, 1]
  const labels = ticks.map((tick) => {
    if (data.times !== null && data.frameCount > 1) {
      const start = data.times[0] ?? 0
      const span = (data.times[data.frameCount - 1] ?? 0) - start
      return timeText(span > 0 ? start + span * tick : undefined)
    }
    return `${Math.round(tick * Math.max(0, data.frameCount - 1))}`
  })
  const playhead =
    data.times !== null && data.frameCount > 1
      ? xFraction(data.times, index, data.frameCount)
      : progressAt(index, data.frameCount)
  return (
    <ChartShell
      chart={data.chart}
      state={data.state}
      {...(data.reason === undefined ? {} : { reason: data.reason })}
      testId={testId}
      legend={<Legend rows={rows} narrow={narrow} testId={`${testId}-legend`} />}
      footer={<p className="embodiment-chart__caption">零基线独立绘制；点击、拖动或方向键逐帧定位。</p>}
    >
      <PlotSlider
        chartId={data.chart.id}
        title={data.chart.title}
        index={index}
        count={data.frameCount}
        valueText={readingText(data, rows, index)}
        onSeek={seekIndex}
        onLocate={(fraction) => seekFraction(fraction)}
        describedBy={guidance}
      >
        <SvgScene scene={scene} playhead={playhead} testId={testId} />
        <div className="embodiment-chart__ticks" aria-hidden>
          {ticks.map((tick, order) => (
            <span key={tick} style={{ left: `${tick * 100}%` }}>{labels[order]} s</span>
          ))}
        </div>
      </PlotSlider>
    </ChartShell>
  )
}

interface PhaseGeometry {
  xMinimum: number
  xMaximum: number
  yMinimum: number
  yMaximum: number
  lines: SceneLine[]
  grid: string
  zeros: SceneZero[]
}

function PhasePlaneChart({
  data,
  index,
  narrow,
  seekIndex,
  testId,
  guidance,
}: {
  data: ResolvedChart
  index: number
  narrow: boolean
  seekIndex: (frameIndex: number) => void
  testId: string
  guidance: string
}) {
  const xValues = data.xValues
  const geometry = useMemo<PhaseGeometry | null>(() => {
    if (xValues === null) return null
    const includeZero = data.chart.zeroLine === true
    const [xMinimum, xMaximum] = extent([...xValues, ...(data.compareXValues ?? [])], includeZero)
    const yNumbers: number[] = []
    for (const entry of data.series) {
      if (entry.values !== null) yNumbers.push(...entry.values)
      if (entry.compare !== null) yNumbers.push(...entry.compare)
    }
    const [yMinimum, yMaximum] = extent(yNumbers, includeZero)
    const lines: SceneLine[] = []
    data.series.forEach((entry, seriesIndex) => {
      if (entry.values !== null) {
        lines.push({
          path: pathOf(sampleIndices(entry.values.length).map((at) => ({
            x: scaleX(xValues[at] ?? Number.NaN, xMinimum, xMaximum),
            y: scaleY(entry.values?.[at] ?? Number.NaN, yMinimum, yMaximum),
          }))),
          series: seriesIndex,
          compare: false,
        })
      }
      if (entry.compare !== null && data.compareXValues !== null) {
        lines.push({
          path: pathOf(sampleIndices(entry.compare.length).map((at) => ({
            x: scaleX(data.compareXValues?.[at] ?? Number.NaN, xMinimum, xMaximum),
            y: scaleY(entry.compare?.[at] ?? Number.NaN, yMinimum, yMaximum),
          }))),
          series: seriesIndex,
          compare: true,
        })
      }
    })
    return {
      xMinimum,
      xMaximum,
      yMinimum,
      yMaximum,
      lines,
      grid: `M0 ${plotY(0.5)}H${W}M${plotX(0.5)} 0V${H}`,
      zeros: includeZero
        ? [
            { x1: 0, y1: scaleY(0, yMinimum, yMaximum), x2: W, y2: scaleY(0, yMinimum, yMaximum) },
            { x1: scaleX(0, xMinimum, xMaximum), y1: 0, x2: scaleX(0, xMinimum, xMaximum), y2: H },
          ]
        : [],
    }
  }, [data, xValues])

  const rows = useMemo(() => rowsFor(data, index), [data, index])
  if (geometry === null || xValues === null) {
    return (
      <ChartShell
        chart={data.chart}
        state="unavailable"
        reason={data.reason ?? '相平面缺少横轴通道'}
        testId={testId}
        legend={<Legend rows={rows} narrow={narrow} testId={`${testId}-legend`} />}
      />
    )
  }
  const points: ScenePoint[] = data.series.flatMap((entry, seriesIndex) => {
    const x = xValues[index]
    const y = entry.values?.[index]
    return finite(x) && finite(y)
      ? [{ x: scaleX(x, geometry.xMinimum, geometry.xMaximum), y: scaleY(y, geometry.yMinimum, geometry.yMaximum), series: seriesIndex }]
      : []
  })
  const scene: ChartScene = {
    grid: geometry.grid,
    lines: geometry.lines,
    rects: [],
    points,
    zeros: geometry.zeros,
  }
  const locate = (fractionX: number, fractionY: number): void => {
    const anchor = data.series.find((entry) => entry.values !== null)
    if (anchor === undefined) return
    const xSpan = geometry.xMaximum - geometry.xMinimum
    const ySpan = geometry.yMaximum - geometry.yMinimum
    let best = -1
    let distance = Infinity
    for (let at = 0; at < data.frameCount; at += 1) {
      const xValue = xValues[at]
      const yValue = anchor.values?.[at]
      if (!finite(xValue) || !finite(yValue)) continue
      const dx = (xSpan > 0 ? (xValue - geometry.xMinimum) / xSpan : 0.5) - fractionX
      const dy = (ySpan > 0 ? (geometry.yMaximum - yValue) / ySpan : 0.5) - fractionY
      const next = dx * dx + dy * dy
      if (next < distance) {
        distance = next
        best = at
      }
    }
    if (best >= 0) seekIndex(best)
  }
  const xLabel =
    data.series.find((entry) => entry.ref.channel === data.chart.xChannel)?.ref.label ??
    data.chart.xChannel ??
    'x'
  return (
    <ChartShell
      chart={data.chart}
      state={data.state}
      {...(data.reason === undefined ? {} : { reason: data.reason })}
      testId={testId}
      legend={<Legend rows={rows} narrow={narrow} testId={`${testId}-legend`} />}
      footer={<p className="embodiment-chart__caption">x：{xLabel} · y：{data.series.map((entry) => entry.ref.label).join('、')}；点击相点按最近轨迹帧定位。</p>}
    >
      <PlotSlider
        chartId={data.chart.id}
        title={data.chart.title}
        index={index}
        count={data.frameCount}
        valueText={readingText(data, rows, index)}
        onSeek={seekIndex}
        onLocate={locate}
        describedBy={guidance}
      >
        <SvgScene scene={scene} />
      </PlotSlider>
    </ChartShell>
  )
}

function contactRuns(values: Float32Array | null): ContactRun[] {
  if (values === null) return []
  const runs: ContactRun[] = []
  let open: ContactRun | undefined
  for (const [index, value] of values.entries()) {
    if (Number.isFinite(value) && value > 0) {
      if (open) open.last = index
      else open = { first: index, last: index }
    } else if (open) {
      runs.push(open)
      open = undefined
    }
  }
  if (open) runs.push(open)
  return runs
}

function contactSeconds(run: ContactRun, data: ResolvedChart): number {
  if (data.times !== null && run.last < data.times.length) {
    return Math.max(0, (data.times[run.last] ?? 0) - (data.times[run.first] ?? 0))
  }
  return data.sampleHz > 0 ? (run.last - run.first) / data.sampleHz : 0
}

function ContactTimelineChart({
  data,
  index,
  narrow,
  seekFraction,
  seekIndex,
  testId,
  guidance,
}: {
  data: ResolvedChart
  index: number
  narrow: boolean
  seekFraction: (fraction: number) => void
  seekIndex: (frameIndex: number) => void
  testId: string
  guidance: string
}) {
  const geometry = useMemo(() => {
    const laneHeight = (H - PAD * 2) / Math.max(1, data.series.length)
    const rects: SceneRect[] = []
    const lanes = data.series.map((entry, seriesIndex) => {
      const runs = contactRuns(entry.values)
      const compareRuns = contactRuns(entry.compare)
      const y = PAD + seriesIndex * laneHeight + 3
      const height = Math.max(6, laneHeight - 6)
      for (const run of runs) {
        const start = xFraction(data.times, run.first, data.frameCount)
        const end = xFraction(data.times, run.last, data.frameCount)
        rects.push({ x: plotX(start), y, width: Math.max(2, plotX(end) - plotX(start)), height, series: seriesIndex, compare: false })
      }
      for (const run of compareRuns) {
        const start = progressAt(run.first, entry.compare?.length ?? 1)
        const end = progressAt(run.last, entry.compare?.length ?? 1)
        rects.push({ x: plotX(start), y, width: Math.max(2, plotX(end) - plotX(start)), height, series: seriesIndex, compare: true })
      }
      return { entry, runs, compareRuns, seconds: runs.reduce((total, run) => total + contactSeconds(run, data), 0) }
    })
    return { rects, lanes }
  }, [data])

  const rows = useMemo(() => rowsFor(data, index), [data, index])
  const playhead =
    data.times !== null && data.frameCount > 1
      ? xFraction(data.times, index, data.frameCount)
      : progressAt(index, data.frameCount)
  return (
    <ChartShell
      chart={data.chart}
      state={data.state}
      {...(data.reason === undefined ? {} : { reason: data.reason })}
      testId={testId}
      legend={<Legend rows={rows} narrow={narrow} testId={`${testId}-legend`} />}
      footer={
        <ul className="embodiment-chart__lanes">
          {geometry.lanes.map((lane, laneIndex) => (
            <li key={`lane-${laneIndex}`} data-testid={`${testId}-lane-${laneIndex}`}>
              <span className="embodiment-chart__lane-label" title={lane.entry.ref.label}>
                {narrow ? shortLabel(lane.entry.ref.label) : lane.entry.ref.label}
              </span>
              <span>{lane.runs.length} 段 · {lane.seconds.toFixed(2)} s</span>
              {lane.compareRuns.length > 0 && <span className="embodiment-chart__lane-compare">前 {lane.compareRuns.length} 段</span>}
            </li>
          ))}
        </ul>
      }
    >
      <PlotSlider
        chartId={data.chart.id}
        title={data.chart.title}
        index={index}
        count={data.frameCount}
        valueText={readingText(data, rows, index)}
        onSeek={seekIndex}
        onLocate={(fraction) => seekFraction(fraction)}
        describedBy={guidance}
      >
        <SvgScene scene={{ grid: '', lines: [], rects: geometry.rects, points: [], zeros: [] }} playhead={playhead} testId={testId} />
      </PlotSlider>
    </ChartShell>
  )
}

function summarizeSeries(values: Float32Array | null, ref: TelemetrySeriesRef): Summary | undefined {
  if (values === null) return undefined
  let chosen: number | undefined
  let chosenIndex = -1
  const role = ref.role ?? 'measured'
  if (role === 'effort') {
    let magnitude = -Infinity
    for (const [index, value] of values.entries()) {
      if (Number.isFinite(value) && Math.abs(value) > magnitude) {
        magnitude = Math.abs(value)
        chosen = value
        chosenIndex = index
      }
    }
  } else if (role === 'threshold') {
    let minimum = Infinity
    for (const [index, value] of values.entries()) {
      if (Number.isFinite(value) && value < minimum) {
        minimum = value
        chosen = value
        chosenIndex = index
      }
    }
  } else {
    for (let index = values.length - 1; index >= 0; index -= 1) {
      const value = values[index]
      if (finite(value)) {
        chosen = value
        chosenIndex = index
        break
      }
    }
  }
  return chosen === undefined || chosenIndex < 0 ? undefined : { value: chosen, index: chosenIndex }
}

function summaryLabel(ref: TelemetrySeriesRef): string {
  if (ref.role === 'effort') return '峰值'
  if (ref.role === 'threshold') return '最小值'
  if (ref.role === 'command') return '末帧指令'
  return '末帧'
}

function BarSummaryChart({
  data,
  narrow,
  seekIndex,
  testId,
}: {
  data: ResolvedChart
  narrow: boolean
  seekIndex: (frameIndex: number) => void
  testId: string
}) {
  const items = useMemo(
    () =>
      data.series.map((entry) => ({
        ref: entry.ref,
        summary: summarizeSeries(entry.values, entry.ref),
        compare: entry.compare === null ? undefined : summarizeSeries(entry.compare, entry.ref),
      })),
    [data],
  )
  const values = items.flatMap((item) => [
    ...(item.summary === undefined ? [] : [item.summary.value]),
    ...(item.compare === undefined ? [] : [item.compare.value]),
  ])
  const [minimum, maximum] = extent(values, true)
  const percent = (value: number): number =>
    maximum > minimum ? ((value - minimum) / (maximum - minimum)) * 100 : 50
  const zero = percent(0)
  const rows: LegendRow[] = items.map((item) => ({
    ref: item.ref,
    value: item.summary?.value,
    compare: item.compare === undefined ? undefined : item.compare.value,
  }))
  return (
    <ChartShell
      chart={data.chart}
      state={data.state}
      {...(data.reason === undefined ? {} : { reason: data.reason })}
      testId={testId}
      legend={<Legend rows={rows} narrow={narrow} testId={`${testId}-legend`} />}
      footer={<p className="embodiment-chart__caption">柱值按角色汇总：驱动力取绝对值峰值，阈值取最小值，其余取末帧；点击柱跳到该记录帧。</p>}
    >
      <div className="embodiment-chart__bars" data-testid={`${testId}-bars`}>
        {items.map((item, index) => {
          const summary = item.summary
          const start = summary === undefined ? zero : percent(summary.value)
          const compare = item.compare === undefined ? undefined : percent(item.compare.value)
          return (
            <button
              key={`${item.ref.channel}-${index}`}
              type="button"
              className="embodiment-chart__bar-row"
              data-testid={`bar-${data.chart.id}-${index}`}
              data-series-index={index}
              aria-label={`${item.ref.label} ${summaryLabel(item.ref)} ${numberText(summary?.value)} ${item.ref.unit ?? ''}`}
              title={`${item.ref.label} · ${summaryLabel(item.ref)} ${numberText(summary?.value)} ${item.ref.unit ?? ''}`}
              disabled={summary === undefined}
              onClick={() => summary !== undefined && seekIndex(summary.index)}
            >
              <span className="embodiment-chart__bar-label" title={item.ref.label}>
                {narrow ? shortLabel(item.ref.label) : item.ref.label}
              </span>
              <span className="embodiment-chart__bar-value">
                {summaryLabel(item.ref)} {numberText(summary?.value)}
                {item.ref.unit !== undefined && <span className="embodiment-chart__unit">{item.ref.unit}</span>}
              </span>
              <span className="embodiment-chart__bar-track">
                <span className="embodiment-chart__zero embodiment-chart__bar-zero" style={{ left: `${zero}%` }} />
                {compare !== undefined && (
                  <span
                    className="embodiment-chart__bar-compare"
                    data-series-index={index}
                    style={{ left: `${Math.min(start, compare)}%`, width: `${Math.max(1, Math.abs(start - compare))}%` }}
                  />
                )}
                {summary !== undefined && (
                  <span
                    className="embodiment-chart__bar-fill"
                    data-series-index={index}
                    data-sign={summary.value >= 0 ? 'positive' : 'negative'}
                    style={{ left: `${Math.min(start, zero)}%`, width: `${Math.max(1, Math.abs(start - zero))}%` }}
                  />
                )}
              </span>
              {item.compare !== undefined && <span className="embodiment-chart__bar-compare-value">前 {numberText(item.compare.value)}</span>}
            </button>
          )
        })}
        <div className="embodiment-chart__bar-axis" aria-hidden>
          <span>{numberText(minimum)}</span>
          <span>{numberText(maximum)}</span>
        </div>
      </div>
    </ChartShell>
  )
}

export const EMBODIMENT_TELEMETRY_CSS = `
.embodiment-telemetry{container-type:inline-size;container-name:embodiment-telemetry;display:flex;flex-direction:column;gap:var(--space-3);min-width:0;color:var(--fg);background:var(--bg);font-family:var(--font-body)}
.embodiment-telemetry__head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--space-2);min-width:0}
.embodiment-telemetry__identity{display:flex;flex-direction:column;gap:2px;min-width:0}
.embodiment-telemetry__title{margin:0;overflow:hidden;color:var(--fg);font-size:var(--text-md);font-weight:600;text-overflow:ellipsis;white-space:nowrap}
.embodiment-telemetry__meta{overflow:hidden;color:var(--fg-muted);font-size:var(--text-xs);text-overflow:ellipsis;white-space:nowrap}
.embodiment-telemetry__nav{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1);min-width:0}
.embodiment-telemetry__step,.embodiment-telemetry__bookmark{display:inline-flex;align-items:center;gap:var(--space-1);min-height:26px;padding:0 var(--space-2);border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--bg-elevated);color:var(--fg);font:inherit;font-size:var(--text-xs);white-space:nowrap;cursor:pointer}
.embodiment-telemetry__step:disabled,.embodiment-telemetry__bookmark:disabled{opacity:.45;cursor:default}
.embodiment-telemetry__step:focus-visible,.embodiment-telemetry__bookmark:focus-visible,.embodiment-telemetry:focus-visible,.embodiment-chart__plot:focus-visible,.embodiment-chart__bar-row:focus-visible{outline:2px solid var(--focus-ring);outline-offset:2px}
.embodiment-telemetry__readout{color:var(--fg-muted);font-family:var(--font-mono);font-size:var(--text-xs);font-variant-numeric:tabular-nums;white-space:nowrap}
.embodiment-telemetry__status{margin:0;padding:var(--space-2) var(--space-3);border:1px solid var(--warning-edge);border-radius:var(--radius-sm);background:var(--warning-soft);color:var(--fg);font-size:var(--text-sm)}
.embodiment-telemetry__bookmarks{display:flex;flex-wrap:wrap;gap:var(--space-1);min-width:0}
.embodiment-telemetry__bookmark[data-severity='fail']{border-color:var(--danger);color:var(--danger)}
.embodiment-telemetry__bookmark[data-severity='warn']{border-color:var(--warning);color:var(--warning)}
.embodiment-telemetry__bookmark[data-severity='pass']{border-color:var(--success);color:var(--success)}
.embodiment-telemetry__bookmark-time{color:var(--fg-muted);font-family:var(--font-mono)}
.embodiment-telemetry__charts{display:flex;flex-direction:column;gap:var(--space-3);min-width:0}
.embodiment-telemetry__hint{margin:0;color:var(--fg-muted);font-size:var(--text-xs);line-height:var(--leading-snug)}
.embodiment-chart{display:flex;flex-direction:column;gap:var(--space-2);min-width:0;padding:var(--space-3);border:1px solid var(--border);border-radius:var(--radius-md);background:var(--surface-card)}
.embodiment-chart__head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:var(--space-1) var(--space-2);min-width:0}
.embodiment-chart__title{margin:0;overflow:hidden;color:var(--fg);font-size:var(--text-sm);font-weight:600;text-overflow:ellipsis;white-space:nowrap}
.embodiment-chart__kind{flex:none;color:var(--fg-muted);font-size:var(--text-xs);white-space:nowrap}
.embodiment-chart__legend{display:grid;grid-template-columns:8px minmax(0,1fr) auto auto;gap:3px var(--space-2);align-items:center;min-width:0;margin:0;padding:0;list-style:none}
.embodiment-chart__legend-row{display:contents;min-width:0}
.embodiment-chart__legend-row[data-series-index='0'],.embodiment-chart [data-series-index='0']{--series-color:var(--link)}
.embodiment-chart__legend-row[data-series-index='1'],.embodiment-chart [data-series-index='1']{--series-color:var(--brand)}
.embodiment-chart__legend-row[data-series-index='2'],.embodiment-chart [data-series-index='2']{--series-color:var(--success)}
.embodiment-chart__legend-row[data-series-index='3'],.embodiment-chart [data-series-index='3']{--series-color:var(--warning)}
.embodiment-chart__legend-row[data-series-index='4'],.embodiment-chart [data-series-index='4']{--series-color:var(--danger)}
.embodiment-chart__legend-row[data-series-index='5'],.embodiment-chart [data-series-index='5']{--series-color:var(--ink-fog)}
.embodiment-chart__legend-row[data-series-index='6'],.embodiment-chart [data-series-index='6']{--series-color:var(--brand-hover)}
.embodiment-chart__legend-row[data-series-index='7'],.embodiment-chart [data-series-index='7']{--series-color:var(--ink-mute)}
.embodiment-chart__swatch{width:8px;height:8px;border-radius:2px;background:var(--series-color,var(--fg-muted))}
.embodiment-chart__legend-label{min-width:0;overflow:hidden;color:var(--fg);font-size:var(--text-xs);text-overflow:ellipsis;white-space:nowrap}
.embodiment-chart__legend-value{color:var(--fg);font-family:var(--font-mono);font-size:var(--text-xs);font-variant-numeric:tabular-nums;text-align:end;white-space:nowrap}
.embodiment-chart__unit{margin-inline-start:3px;color:var(--fg-muted);font-size:10px}
.embodiment-chart__legend-compare{color:var(--fg-muted);font-family:var(--font-mono);font-size:10px;font-variant-numeric:tabular-nums;text-align:end;white-space:nowrap}
.embodiment-chart__legend-row[data-missing='true'] .embodiment-chart__legend-value{color:var(--danger)}
.embodiment-chart__plot{position:relative;min-width:0;height:150px;touch-action:none;cursor:crosshair;border-radius:var(--radius-sm);background:var(--bg-elevated)}
.embodiment-chart__plot svg{display:block;width:100%;height:100%}
.embodiment-chart__grid{fill:none;stroke:var(--ink-mute);stroke-opacity:.55;stroke-width:1}
.embodiment-chart__zero{stroke:var(--fg-muted);stroke-opacity:1;stroke-width:1.3}
.embodiment-chart__line{fill:none;stroke:var(--series-color,var(--fg-muted));stroke-width:1.8;vector-effect:non-scaling-stroke}
.embodiment-chart__line[data-compare='true']{opacity:.72;stroke-dasharray:6 4;stroke-width:1.3}
.embodiment-chart__contact{fill:var(--series-color,var(--fg-muted));fill-opacity:.38;stroke:var(--series-color,var(--fg-muted));stroke-width:1}
.embodiment-chart__contact[data-compare='true']{fill-opacity:.12;stroke-dasharray:5 4;stroke-opacity:.75}
.embodiment-chart__point{fill:var(--series-color,var(--fg-muted));stroke:var(--surface-card);stroke-width:2}
.embodiment-chart__playhead{position:absolute;top:0;bottom:0;width:1.5px;background:var(--brand);pointer-events:none;transform:translateX(-50%)}
.embodiment-chart__ticks{position:relative;height:16px;margin-top:2px;color:var(--fg-muted);font-family:var(--font-mono);font-size:10px}
.embodiment-chart__ticks span{position:absolute;transform:translateX(-50%);white-space:nowrap}
.embodiment-chart__ticks span:first-child{transform:none}
.embodiment-chart__ticks span:last-child{transform:translateX(-100%)}
.embodiment-chart__note{margin:0;color:var(--warning);font-size:var(--text-xs)}
.embodiment-chart__empty{padding:var(--space-4) var(--space-3);border:1px dashed var(--border-strong);border-radius:var(--radius-sm);color:var(--fg-muted);font-size:var(--text-sm);text-align:center}
.embodiment-chart__caption{margin:0;color:var(--fg-muted);font-size:10px;line-height:var(--leading-snug)}
.embodiment-chart__lanes{display:flex;flex-direction:column;gap:2px;margin:0;padding:0;list-style:none}
.embodiment-chart__lanes li{display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:var(--space-2);align-items:baseline;min-width:0;color:var(--fg-muted);font-size:10px;white-space:nowrap}
.embodiment-chart__lane-label{overflow:hidden;color:var(--fg);text-overflow:ellipsis}
.embodiment-chart__lane-compare{color:var(--fg-muted)}
.embodiment-chart__bars{display:flex;flex-direction:column;gap:var(--space-2);min-width:0}
.embodiment-chart__bar-row{display:grid;grid-template-columns:minmax(0,1fr) auto;grid-template-areas:'label value' 'track track' 'compare compare';gap:2px var(--space-2);align-items:center;width:100%;min-width:0;padding:var(--space-1) 0;border:0;background:transparent;color:var(--fg);font:inherit;text-align:start;cursor:pointer}
.embodiment-chart__bar-row:disabled{cursor:default;opacity:.6}
.embodiment-chart__bar-label{grid-area:label;overflow:hidden;font-size:var(--text-xs);text-overflow:ellipsis;white-space:nowrap}
.embodiment-chart__bar-value{grid-area:value;color:var(--fg);font-family:var(--font-mono);font-size:10px;font-variant-numeric:tabular-nums;white-space:nowrap}
.embodiment-chart__bar-track{position:relative;grid-area:track;display:block;height:18px;border-radius:var(--radius-xs);background:var(--bg-elevated)}
.embodiment-chart__bar-zero{position:absolute;top:0;bottom:0;width:1px;background:var(--fg-muted);opacity:1;transform:translateX(-50%)}
.embodiment-chart__bar-fill{position:absolute;top:3px;height:5px;border-radius:1px;background:var(--series-color,var(--fg-muted))}
.embodiment-chart__bar-fill[data-sign='negative']{background:var(--danger)}
.embodiment-chart__bar-compare{position:absolute;top:10px;height:5px;border:1px dashed var(--series-color,var(--fg-muted));border-radius:1px;opacity:.75}
.embodiment-chart__bar-compare-value{grid-area:compare;color:var(--fg-muted);font-family:var(--font-mono);font-size:10px;white-space:nowrap}
.embodiment-chart__bar-axis{display:flex;justify-content:space-between;color:var(--fg-muted);font-family:var(--font-mono);font-size:10px}
.embodiment-telemetry[data-narrow='true'] .embodiment-telemetry__nav,.embodiment-telemetry[data-narrow='true'] .embodiment-telemetry__readout{flex-basis:100%;width:100%}
.embodiment-telemetry[data-narrow='true'] .embodiment-chart{padding:var(--space-2);gap:var(--space-1)}
.embodiment-telemetry[data-narrow='true'] .embodiment-chart__plot{height:128px}
@container embodiment-telemetry (max-width:560px){.embodiment-telemetry__nav,.embodiment-telemetry__readout{flex-basis:100%;width:100%}.embodiment-chart{padding:var(--space-2);gap:var(--space-1)}.embodiment-chart__plot{height:128px}}
`

export function TelemetryLab({
  view,
  replay = null,
  compareReplay = null,
  frameIndex,
  onSeek,
  bookmarks = [],
  status,
  statusMessage,
  width,
  className,
}: TelemetryLabProps) {
  const guidance = useId()
  const rootRef = useRef<HTMLElement>(null)
  const measured = useMeasuredWidth(rootRef)
  const availableWidth = width !== undefined ? width : measured
  const narrow = availableWidth > 0 && availableWidth < NARROW_WIDTH
  const mismatch = replay !== null && replay.meta.runId !== view.runId
  const primary = mismatch ? null : replay
  const compareMismatch =
    compareReplay !== null &&
    view.compareRunId !== undefined &&
    compareReplay.meta.runId !== view.compareRunId
  const compare =
    compareReplay === null || compareMismatch ? null : compareReplay
  const effectiveStatus = status ?? (mismatch ? 'error' : primary ? 'ready' : 'loading')
  const fallback =
    effectiveStatus === 'error'
      ? statusMessage ?? (mismatch ? '回放 runId 与清单视图不一致' : '回放不可用')
      : effectiveStatus === 'loading'
        ? statusMessage ?? '回放尚未载入，图表等待真实数据'
        : statusMessage ?? '回放没有可绘制的帧'
  const charts = useMemo(
    () => resolveCharts(view, primary, compare, fallback),
    [view, primary, compare, fallback],
  )
  const count = primary?.frameCount ?? 0
  const index = frameAt(frameIndex, count)
  const times = charts[0]?.times ?? null
  const span = times !== null && times.length > 1 ? (times[times.length - 1] ?? 0) - (times[0] ?? 0) : 0
  const seekFraction = useCallback(
    (fraction: number) => {
      if (primary === null || count <= 0) return
      const at = clamp(fraction, 0, 1)
      if (times !== null && span > 0) {
        onSeek(nearestIndexAtTime(primary, (times[0] ?? 0) + at * span))
      } else {
        onSeek(clamp(Math.round(at * (count - 1)), 0, count - 1))
      }
    },
    [primary, count, times, span, onSeek],
  )
  const seekIndex = useCallback(
    (next: number) => {
      if (count > 0) onSeek(frameAt(next, count))
    },
    [count, onSeek],
  )
  const seekTime = useCallback(
    (timeS: number) => {
      if (primary !== null && count > 0) onSeek(nearestIndexAtTime(primary, timeS))
    },
    [primary, count, onSeek],
  )
  const readout = count > 0 ? `帧 ${index} / ${count - 1} · ${timeText(valueAt(times, index))} s` : '无帧'

  return (
    <section
      ref={rootRef}
      className={`embodiment-telemetry${className ? ` ${className}` : ''}`}
      data-view-id={view.id}
      data-run-id={view.runId}
      data-narrow={narrow ? 'true' : 'false'}
      aria-label={`${view.title} 遥测实验台`}
      aria-describedby={guidance}
      tabIndex={0}
      onKeyDown={(event) => seekByKey(event, index, count, onSeek)}
    >
      <style data-embodiment-telemetry="">{EMBODIMENT_TELEMETRY_CSS}</style>
      <header className="embodiment-telemetry__head">
        <div className="embodiment-telemetry__identity">
          <h2 className="embodiment-telemetry__title" title={view.title}>{view.title}</h2>
          <span className="embodiment-telemetry__meta">
            {view.runId} · {count} 帧{compare !== null ? ` · 对比 ${compare.meta.runId}` : ''}
          </span>
        </div>
        <div className="embodiment-telemetry__nav" role="group" aria-label="帧导航">
          <button type="button" className="embodiment-telemetry__step" aria-label="跳到首帧" title="跳到首帧" disabled={count <= 1 || index <= 0} onClick={() => seekIndex(0)}>
            <SkipBack size={13} aria-hidden />
          </button>
          <button type="button" className="embodiment-telemetry__step" aria-label="上一帧" title="上一帧" disabled={count <= 1 || index <= 0} onClick={() => seekIndex(index - 1)}>
            <ChevronLeft size={13} aria-hidden />
          </button>
          <output className="embodiment-telemetry__readout" aria-live="off">{readout}</output>
          <button type="button" className="embodiment-telemetry__step" aria-label="下一帧" title="下一帧" disabled={count <= 1 || index >= count - 1} onClick={() => seekIndex(index + 1)}>
            <ChevronRight size={13} aria-hidden />
          </button>
          <button type="button" className="embodiment-telemetry__step" aria-label="跳到末帧" title="跳到末帧" disabled={count <= 1 || index >= count - 1} onClick={() => seekIndex(count - 1)}>
            <SkipForward size={13} aria-hidden />
          </button>
        </div>
      </header>
      {effectiveStatus !== 'ready' && <p className="embodiment-telemetry__status" role={effectiveStatus === 'error' ? 'alert' : 'status'}>{fallback}</p>}
      {compareMismatch && <p className="embodiment-telemetry__status" role="status">对比回放 {compareReplay?.meta.runId} 与清单 compareRunId {view.compareRunId} 不一致，未叠加。</p>}
      {bookmarks.length > 0 && (
        <div className="embodiment-telemetry__bookmarks" role="group" aria-label="事件书签">
          {bookmarks.map((bookmark, order) => (
            <button
              key={`${bookmark.label}-${order}`}
              type="button"
              className="embodiment-telemetry__bookmark"
              data-severity={bookmark.severity ?? 'info'}
              data-testid={`bookmark-${order}`}
              title={`${SEVERITY_LABEL[bookmark.severity ?? 'info']} · ${bookmark.label}${bookmark.note ? `：${bookmark.note}` : ''}`}
              disabled={count <= 0}
              onClick={() => seekTime(bookmark.tS)}
            >
              {bookmark.label}
              <span className="embodiment-telemetry__bookmark-time">{timeText(bookmark.tS)} s</span>
            </button>
          ))}
        </div>
      )}
      <div className="embodiment-telemetry__charts">
        {charts.map((chart) => {
          const testId = `chart-${chart.chart.id}`
          const shared = {
            data: chart,
            index,
            narrow,
            seekIndex,
            testId,
            guidance,
          }
          if (chart.chart.type === 'timeseries') {
            return <TimeseriesChart key={chart.chart.id} {...shared} seekFraction={seekFraction} />
          }
          if (chart.chart.type === 'phase-plane') {
            return <PhasePlaneChart key={chart.chart.id} {...shared} />
          }
          if (chart.chart.type === 'contact-timeline') {
            return <ContactTimelineChart key={chart.chart.id} {...shared} seekFraction={seekFraction} />
          }
          return <BarSummaryChart key={chart.chart.id} data={chart} narrow={narrow} seekIndex={seekIndex} testId={testId} />
        })}
      </div>
      <span id={guidance} hidden>
        点击、拖动或使用方向键逐帧定位；Home 和 End 跳到首尾。所有图表共享同一播放游标。
      </span>
      <p className="embodiment-telemetry__hint">所有图表共享同一播放游标；点击、拖动、书签和键盘都只定位到一帧。{narrow ? ' 窄栏使用短标签与独立数值列，标签保持单行。' : ''}</p>
    </section>
  )
}
