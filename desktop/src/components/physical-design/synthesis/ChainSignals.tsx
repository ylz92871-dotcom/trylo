// Joint, grip and load-loss readings for one synthesized-chain attempt. The
// caller owns the playhead; every number comes from the recorded frame at
// `index`. A previous trial is aligned by phase progress (peerFrame), never by
// clock time, and a phase it lacks stays blank instead of borrowing a sample.
import { useId, useMemo, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { Clock3, LocateFixed } from 'lucide-react'
import { phaseName } from '../MotionIndex'
import { fraction, nearestFrame } from '../signals-data'
import { peerFrame } from './changes'
import { chainSignal, type ChainSignal, type ChainSignalRow } from './signals'
import type { ChainFrame, ChainTrace } from './types'

const guidance = '点击或拖动定位，方向键逐帧移动，Home 和 End 跳至首尾。'
const fallbackStepMs = 10
const turnPattern = /^turn_(\d+)$/
const axisNames: Record<string, [string, string]> = {
  wrist: ['腕关节', '腕'],
  reach: ['伸缩', '伸缩'],
  z: ['升降', '升降'],
  left: ['左指', '左指'],
  right: ['右指', '右指'],
}

export interface ChainSignalsProps {
  trace: ChainTrace
  previous?: ChainTrace
  index: number
  onSeek: (index: number) => void
}

type PhaseRun = { phase: string; first: number; last: number; progress: number }
type ContactRun = { first: number; last: number; startMs: number; endMs: number }
type PeakReading = { index: number; count: number; value: number }
type Available = { previous: ChainTrace; previousSignal: ChainSignal; peers: (number | null)[] }
type Point = { x: number; y: number }
type SeriesPaths = { path: string; area: string; dots: string }
type Reading = { label: string; command?: string; value: string; previous?: string }

export function axisLabel(axis: string): string {
  const turn = turnPattern.exec(axis)
  return turn ? `第 ${Number(turn[1]) + 1} 转轴` : (axisNames[axis]?.[0] ?? axis)
}

function axisShort(axis: string): string {
  const turn = turnPattern.exec(axis)
  return turn ? `转${Number(turn[1]) + 1}` : (axisNames[axis]?.[1] ?? axis)
}

// Progress inside the contiguous phase run that contains `index`. The previous
// trial uses the same measure, so different durations still line up by phase.
function phaseProgressAt(frames: readonly ChainFrame[], index: number): PhaseRun | undefined {
  const frame = frames[index]
  if (!frame) return undefined
  let first = index
  let last = index
  while (first > 0 && frames[first - 1]!.phase === frame.phase) first--
  while (last + 1 < frames.length && frames[last + 1]!.phase === frame.phase) last++
  const span = last - first
  return {
    phase: frame.phase,
    first,
    last,
    progress: span > 0 ? Math.round(((index - first) * 100) / span) : 0,
  }
}

// A run of one sample has zero observed span; the component never invents a
// sample period to lengthen it.
function contactRuns(frames: readonly ChainFrame[]): ContactRun[] {
  const runs: ContactRun[] = []
  let open: ContactRun | undefined
  for (const [index, frame] of frames.entries()) {
    if (frame.touch === true && Number.isFinite(frame.t_ms)) {
      if (open) {
        open.last = index
        open.endMs = frame.t_ms
      } else open = { first: index, last: index, startMs: frame.t_ms, endMs: frame.t_ms }
      continue
    }
    if (open) {
      runs.push(open)
      open = undefined
    }
  }
  if (open) runs.push(open)
  return runs
}

function contactText(
  frames: readonly ChainFrame[],
  runs: readonly ContactRun[],
  index: number,
): string {
  const frame = frames[index]
  if (!frame) return '—'
  if (index > 0 && frames[index - 1]?.touch === true && frame.touch !== true) {
    return `失载 ${seconds(frame.t_ms)} s`
  }
  if (frame.touch !== true) return '未接触'
  const run = runs.find((candidate) => index >= candidate.first && index <= candidate.last)
  return run
    ? `接触 ${seconds(run.startMs)} s 起（${seconds(frame.t_ms - run.startMs)} s）`
    : '接触中'
}

function extremeReading(
  rows: readonly ChainSignalRow[],
  read: (row: ChainSignalRow) => number,
): PeakReading {
  let size = -1
  let value = 0
  let index = 0
  let count = 0
  for (const [rowIndex, row] of rows.entries()) {
    const next = read(row)
    if (Math.abs(next) > size) {
      size = Math.abs(next)
      value = next
      index = rowIndex
      count = 1
    } else if (Math.abs(next) === size) count++
  }
  return { index, count, value }
}

function phasePeers(trace: ChainTrace, previous: ChainTrace): (number | null)[] | undefined {
  if (!trace.frames.length || !previous.frames.length || trace === previous) return undefined
  const peers = trace.frames.map((_, index) => peerFrame(trace, previous, index))
  return peers.some((peer) => peer !== null) ? peers : undefined
}

function seconds(ms: number): string {
  return (ms / 1000).toFixed(2)
}

function fixed(value: number, digits: number): string {
  const text = value.toFixed(digits)
  return /^-0(?:\.0+)?$/.test(text) ? text.slice(1) : text
}

function valueText(value: number, digits: number, unit: string): string {
  return Number.isFinite(value) ? `${fixed(value, digits)} ${unit}` : '—'
}

function domain(values: readonly number[], includeZero: boolean): [number, number] {
  let min = Infinity
  let max = -Infinity
  for (const value of values) {
    if (!Number.isFinite(value)) continue
    min = Math.min(min, value)
    max = Math.max(max, value)
  }
  if (includeZero) {
    min = Math.min(min, 0)
    max = Math.max(max, 0)
  }
  return Number.isFinite(min) && Number.isFinite(max) ? [min, max] : [0, 0]
}

function scaleY(value: number, min: number, max: number): number {
  return max === min ? 50 : ((max - value) * 100) / (max - min)
}

function sampleStep(rows: readonly ChainSignalRow[]): number {
  let step = Infinity
  for (let index = 1; index < rows.length; index++) {
    const delta = rows[index]!.ms - rows[index - 1]!.ms
    if (delta > 0 && delta < step) step = delta
  }
  return Number.isFinite(step) ? step : fallbackStepMs
}

function segmentsOf<T>(
  points: readonly (T | undefined)[],
  breakBefore: (index: number) => boolean,
): T[][] {
  const segments: T[][] = []
  let current: T[] = []
  for (const [index, point] of points.entries()) {
    if (point === undefined) {
      if (current.length) segments.push(current)
      current = []
      continue
    }
    if (current.length && breakBefore(index)) {
      segments.push(current)
      current = []
    }
    current.push(point)
  }
  if (current.length) segments.push(current)
  return segments
}

function seriesPaths(
  segments: readonly (readonly Point[])[],
  close?: 'bottom' | 'zero',
  zeroY = 100,
): SeriesPaths {
  let path = ''
  let area = ''
  let dots = ''
  for (const segment of segments) {
    if (!segment.length) continue
    const line = segment
      .map((point, index) => `${index ? 'L' : 'M'}${fixed(point.x, 3)} ${fixed(point.y, 3)}`)
      .join('')
    path += line
    if (segment.length === 1) dots += `${line}h0`
    else if (close)
      area += `${line}V${close === 'bottom' ? '100' : fixed(zeroY, 3)}H${fixed(segment[0]!.x, 3)}Z`
  }
  return { path, area, dots }
}

type TrackData = {
  reading: Reading
  grid: string
  zero?: string
  min: string
  max: string
  series: SeriesPaths
  command?: SeriesPaths
  previous?: SeriesPaths
  peakLabel: string
  peakTime: string
  peakDisabled: boolean
  onPeak: () => void
  dot: number
  previousDot?: number
}

function Track({ reading, left, ...track }: TrackData & { left: string }) {
  return (
    <div className="physical-signals__row">
      <div className="physical-signals__reading" aria-hidden>
        <span className="physical-signals__reading-head">
          <span className="physical-signals__reading-label">{reading.label}</span>
          {reading.command && <span className="physical-signals__command">{reading.command}</span>}
        </span>
        <strong>{reading.value}</strong>
        {reading.previous && <span className="physical-signals__change">{reading.previous}</span>}
      </div>
      <div className="physical-signals__plot" aria-hidden>
        <svg width="100%" height="100%" viewBox="0 0 1000 100" preserveAspectRatio="none">
          <path className="physical-signals__grid" d={track.grid} />
          {track.zero && <path className="physical-signals__zero" d={track.zero} />}
          {track.series.area && <path className="physical-signals__fill" d={track.series.area} />}
          {track.previous?.path && (
            <path className="physical-signals__prior" d={track.previous.path} />
          )}
          {track.command?.path && (
            <path
              className="physical-signals__line"
              d={track.command.path}
              strokeDasharray="6 4"
              opacity={0.55}
            />
          )}
          <path className="physical-signals__line" d={track.series.path} />
          {track.series.dots && <path className="physical-signals__points" d={track.series.dots} />}
        </svg>
        <span className="physical-signals__dot" style={{ left, top: `${track.dot}%` }} />
        {track.previousDot !== undefined && (
          <span
            className="physical-signals__prior-dot"
            style={{ left, top: `${track.previousDot}%` }}
          />
        )}
      </div>
      <div className="physical-signals__scale" aria-hidden>
        <span>{track.max}</span>
        <span>{track.min}</span>
      </div>
      <div className="physical-signals__peaks">
        <button
          type="button"
          className="physical-signals__peak"
          aria-label={track.peakLabel}
          title={track.peakLabel}
          disabled={track.peakDisabled}
          onClick={track.onPeak}
        >
          <LocateFixed size={13} aria-hidden />
          <span>{track.peakTime} s</span>
        </button>
      </div>
    </div>
  )
}

export function ChainSignals({ trace, previous, index, onSeek }: ChainSignalsProps) {
  const description = useId()
  const [chosen, setChosen] = useState<string>()
  const [selected, setSelected] = useState<Available>()

  const frames = trace.frames
  const axes = trace.axes
  const axis = chosen !== undefined && axes.includes(chosen) ? chosen : axes[0]
  const signal = useMemo(() => (axis ? chainSignal(trace, axis) : undefined), [trace, axis])
  const previousSignal = useMemo(
    () => (axis && previous ? chainSignal(previous, axis) : undefined),
    [previous, axis],
  )
  const peers = useMemo(
    () => (previous ? phasePeers(trace, previous) : undefined),
    [trace, previous],
  )
  const available = useMemo(() => {
    if (!previous || !signal || !previousSignal || !peers) return
    if (!trace.frames.length || !previous.frames.length) return
    return { previous, previousSignal, peers }
  }, [previous, signal, previousSignal, peers, trace])
  // Identity comparison clears the comparison when the trace, axis or peer set
  // changes; switching to a structure without this axis cannot keep stale curves.
  const comparison = available === selected ? available : undefined
  const grid = useMemo(() => {
    const base = 'M0 50H1000 M0 100H1000 M250 0V100 M500 0V100 M750 0V100'
    const first = frames[0]
    const last = frames.at(-1)
    if (!first || !last || last.t_ms <= first.t_ms) return base
    let marks = ''
    for (let order = 1; order < frames.length; order++) {
      if (frames[order]!.phase === frames[order - 1]!.phase) continue
      marks += ` M${fixed(((frames[order]!.t_ms - first.t_ms) * 1000) / (last.t_ms - first.t_ms), 3)} 0V100`
    }
    return base + marks
  }, [frames])

  const frame = frames[index]
  if (!axis) {
    return (
      <div role="group" aria-label="关节、夹持和失载读数">
        <section className="physical-chain__section">
          <div className="physical-chain__empty" role="status">
            该结构没有可绘制的关节轴。
          </div>
        </section>
      </div>
    )
  }

  const toolbar = (
    <div className="physical-chain__toolbar" role="group" aria-label="信号轴">
      <strong>关节信号</strong>
      {axes.map((name, order) => (
        <button
          key={`${name}-${order}`}
          type="button"
          aria-pressed={name === axis}
          aria-label={axisLabel(name)}
          title={axisLabel(name)}
          onClick={() => setChosen(name)}
        >
          {axisShort(name)}
        </button>
      ))}
    </div>
  )

  if (!signal || !frame) {
    return (
      <div role="group" aria-label="关节、夹持和失载读数">
        {toolbar}
        <section className="physical-chain__section physical-signals" aria-label="轴信号曲线">
          <div className="physical-signals__empty" role="status">
            {!signal
              ? frames.length
                ? '该轴读数不完整，未绘制曲线。'
                : '该轴没有仿真帧，未绘制曲线。'
              : '当前游标不存在，未显示读数。'}
          </div>
        </section>
      </div>
    )
  }

  const rows = signal.rows
  const firstRow = rows[0]!
  const lastRow = rows.at(-1)!
  const span = lastRow.ms - firstRow.ms
  const step = sampleStep(rows)
  const positionUnit = signal.positionUnit
  const effortUnit = signal.effortUnit
  const effortLabel = effortUnit === 'N·m' ? '力矩' : '推力'
  const positionDigits = positionUnit === 'mm' ? 2 : 3
  const currentRow = rows[index]!
  const time = seconds(frame.t_ms)
  const peer = comparison?.peers[index] ?? null
  const prevFrame = peer !== null ? comparison?.previous.frames[peer] : undefined
  const prevRow = peer !== null ? comparison?.previousSignal.rows[peer] : undefined
  const currentRun = phaseProgressAt(frames, index)
  const peerRun =
    comparison && peer !== null ? phaseProgressAt(comparison.previous.frames, peer) : undefined
  const runs = contactRuns(frames)
  const contact = contactText(frames, runs, index)
  const totalContact = runs.reduce((sum, run) => sum + run.endMs - run.startMs, 0)
  let losses = 0
  for (let order = 1; order < frames.length; order++) {
    if (frames[order - 1]!.touch === true && frames[order]!.touch !== true) losses++
  }

  const xAt = (ms: number) => (span > 0 ? ((ms - firstRow.ms) * 1000) / span : 0)
  const currentBreak = (order: number) => order > 0 && rows[order]!.ms - rows[order - 1]!.ms > step
  const previousBreak = (order: number) =>
    order > 0 &&
    (frames[order]!.phase !== frames[order - 1]!.phase ||
      rows[order]!.ms - rows[order - 1]!.ms > step ||
      (comparison?.peers[order] !== null &&
        comparison?.peers[order] !== undefined &&
        comparison.peers[order - 1] !== null &&
        comparison.peers[order - 1] !== undefined &&
        comparison.peers[order]! < comparison.peers[order - 1]!))
  const previousRows = comparison
    ? comparison.peers.map((value) =>
        value === null ? undefined : comparison.previousSignal.rows[value],
      )
    : undefined
  const previousValues = (previousRows ?? []).filter(
    (row): row is ChainSignalRow => row !== undefined,
  )
  const [positionMin, positionMax] = domain(
    [
      ...rows.map((row) => row.actual),
      ...rows.map((row) => row.command),
      ...previousValues.map((row) => row.actual),
    ],
    false,
  )
  const [effortMin, effortMax] = domain(
    [...rows.map((row) => row.effort), ...previousValues.map((row) => row.effort)],
    true,
  )
  const zeroY = scaleY(0, effortMin, effortMax)
  const positionY = (value: number) => scaleY(value, positionMin, positionMax)
  const effortY = (value: number) => scaleY(value, effortMin, effortMax)
  const path = (
    values: readonly number[],
    y: (value: number) => number,
    close?: 'bottom' | 'zero',
  ) =>
    seriesPaths(
      segmentsOf(
        values.map((value, order) => ({ x: xAt(rows[order]!.ms), y: y(value) })),
        currentBreak,
      ),
      close,
      zeroY,
    )
  const previousPath = (read: (row: ChainSignalRow) => number, y: (value: number) => number) =>
    comparison
      ? seriesPaths(
          segmentsOf(
            (previousRows ?? []).map((row, order) =>
              row ? { x: xAt(rows[order]!.ms), y: y(read(row)) } : undefined,
            ),
            previousBreak,
          ),
        )
      : undefined
  const position = path(
    rows.map((row) => row.actual),
    positionY,
    positionMax === positionMin ? undefined : 'bottom',
  )
  const command = path(
    rows.map((row) => row.command),
    positionY,
  )
  const effort = path(
    rows.map((row) => row.effort),
    effortY,
    effortMax === effortMin ? undefined : 'zero',
  )
  const previousPosition = previousPath((row) => row.actual, positionY)
  const previousEffort = previousPath((row) => row.effort, effortY)

  const errorPeak = extremeReading(rows, (row) => row.actual - row.command)
  const effortPeak = extremeReading(rows, (row) => row.effort)
  const errorTime = seconds(rows[errorPeak.index]?.ms ?? frame.t_ms)
  const effortPeakTime = seconds(rows[effortPeak.index]?.ms ?? frame.t_ms)
  const errorLabel = `定位本次${axisLabel(axis)}位置误差峰值 ${valueText(Math.abs(errorPeak.value), 3, positionUnit)}，${errorTime} 秒`
  const effortPeakLabel = `定位本次${effortLabel}峰值 ${valueText(effortPeak.value, 3, effortUnit)}，${effortPeakTime} 秒`
  const left = `${fraction(frames, index) * 100}%`
  const readings = [
    `${time} 秒`,
    `${axisLabel(axis)} 实测 ${valueText(currentRow.actual, positionDigits, positionUnit)}，指令 ${valueText(currentRow.command, positionDigits, positionUnit)}`,
    `${effortLabel} ${valueText(currentRow.effort, 3, effortUnit)}`,
    `左指 ${valueText(frame.finger_n[0], 3, 'N')}，右指 ${valueText(frame.finger_n[1], 3, 'N')}`,
    `方块底高 ${valueText(frame.block_mm[2] - frame.half_extent_mm[2], 2, 'mm')}`,
    contact,
  ]
  if (prevRow)
    readings.push(`前次实测 ${valueText(prevRow.actual, positionDigits, positionUnit)}，相位已对齐`)
  const ticks = span > 0 ? [0, 0.25, 0.5, 0.75, 1] : [0]
  const previousSpan = comparison
    ? (comparison.previous.frames.at(-1)?.t_ms ?? 0) - (comparison.previous.frames[0]?.t_ms ?? 0)
    : 0

  function locate(event: PointerEvent<HTMLDivElement>) {
    const box = event.currentTarget.getBoundingClientRect()
    if (box.width > 0 && span > 0)
      onSeek(nearestFrame(frames, (event.clientX - box.left) / box.width))
  }

  function move(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || span <= 0) return
    let next: number
    switch (event.key) {
      case 'Home':
        next = 0
        break
      case 'End':
        next = frames.length - 1
        break
      case 'ArrowLeft':
      case 'ArrowDown':
        next = index - 1
        break
      case 'ArrowRight':
      case 'ArrowUp':
        next = index + 1
        break
      default:
        return
    }
    event.preventDefault()
    event.stopPropagation()
    onSeek(Math.max(0, Math.min(frames.length - 1, next)))
  }

  const positionTrack: TrackData = {
    reading: {
      label: axisShort(axis),
      command: `指令 ${valueText(currentRow.command, positionDigits, positionUnit)}`,
      value: valueText(currentRow.actual, positionDigits, positionUnit),
      previous: prevRow
        ? `前次 ${valueText(prevRow.actual, positionDigits, positionUnit)}`
        : undefined,
    },
    grid,
    min: fixed(positionMin, positionUnit === 'mm' ? 1 : 3),
    max: fixed(positionMax, positionUnit === 'mm' ? 1 : 3),
    series: position,
    command,
    previous: previousPosition,
    peakLabel: errorLabel,
    peakTime: errorTime,
    peakDisabled: frames.length === 1,
    onPeak: () => onSeek(errorPeak.index),
    dot: positionY(currentRow.actual),
    previousDot: prevRow ? positionY(prevRow.actual) : undefined,
  }
  const effortTrack: TrackData = {
    reading: {
      label: effortLabel,
      value: valueText(currentRow.effort, 3, effortUnit),
      previous: prevRow ? `前次 ${valueText(prevRow.effort, 3, effortUnit)}` : undefined,
    },
    grid,
    zero: `M0 ${fixed(zeroY, 3)}H1000`,
    min: fixed(effortMin, 3),
    max: fixed(effortMax, 3),
    series: effort,
    previous: previousEffort,
    peakLabel: effortPeakLabel,
    peakTime: effortPeakTime,
    peakDisabled: frames.length === 1,
    onPeak: () => onSeek(effortPeak.index),
    dot: effortY(currentRow.effort),
    previousDot: prevRow ? effortY(prevRow.effort) : undefined,
  }

  return (
    <div role="group" aria-label="关节、夹持和失载读数">
      {toolbar}
      <section
        className="physical-chain__section physical-signals"
        aria-label="轴信号曲线"
        data-comparing={Boolean(comparison)}
        data-axis={axis}
      >
        {available && (
          <div className="physical-signals__toolbar">
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(comparison)}
              className="physical-signals__toggle"
              onClick={() => setSelected(comparison ? undefined : available)}
            >
              <span aria-hidden />
              对比上次
            </button>
            {comparison && (
              <span className="physical-signals__prior-key">前次 {seconds(previousSpan)} s</span>
            )}
          </div>
        )}
        {comparison && (
          <div className="physical-signals__caption">
            <span>相位对齐（同阶段相对进度，不补缺失采样）</span>
            <span>
              {peerRun && peer !== null
                ? `本次${phaseName(currentRun?.phase ?? frame.phase)} ${currentRun?.progress ?? 0}% ↔ 前次${phaseName(peerRun.phase)} ${peerRun.progress}% · 前次 ${seconds(prevFrame?.t_ms ?? 0)} s`
                : `本次${phaseName(currentRun?.phase ?? frame.phase)}：前次无此阶段，留空`}
            </span>
          </div>
        )}
        <div className="physical-signals__row" aria-hidden>
          <span className="physical-signals__time">
            <Clock3 size={13} />
            {time} s
          </span>
          <div className="physical-signals__ticks">
            {ticks.map((tick) => (
              <span key={tick} style={{ left: `${tick * 100}%` }}>
                {seconds(firstRow.ms + span * tick)}
              </span>
            ))}
          </div>
          <span className="physical-signals__unit">s</span>
          <span className="physical-signals__peak-heading">定位峰值</span>
        </div>
        <div className="physical-signals__plots">
          <div
            role="slider"
            className="physical-signals__seek"
            aria-label="关节信号时间"
            aria-valuemin={firstRow.ms}
            aria-valuemax={lastRow.ms}
            aria-valuenow={frame.t_ms}
            aria-valuetext={readings.join('，')}
            aria-describedby={span > 0 ? description : undefined}
            aria-disabled={span <= 0}
            tabIndex={span > 0 ? 0 : -1}
            onKeyDown={move}
            onPointerDown={(event) => {
              if (event.button !== 0 || event.isPrimary === false || span <= 0) return
              event.currentTarget.focus({ preventScroll: true })
              event.currentTarget.setPointerCapture?.(event.pointerId)
              locate(event)
            }}
            onPointerMove={(event) => {
              if (event.currentTarget.hasPointerCapture?.(event.pointerId)) locate(event)
            }}
          >
            <span className="physical-signals__cursor" style={{ left }} />
          </div>
          <Track {...positionTrack} left={left} />
          <Track {...effortTrack} left={left} />
        </div>
        <div className="physical-signals__caption">
          <span>
            双指力 左 {valueText(frame.finger_n[0], 3, 'N')} · 右{' '}
            {valueText(frame.finger_n[1], 3, 'N')}
          </span>
          <span>方块底高 {valueText(frame.block_mm[2] - frame.half_extent_mm[2], 2, 'mm')}</span>
          <span>{contact}</span>
        </div>
        <div className="physical-chain__hint">
          接触合计 {seconds(totalContact)} s · {runs.length} 段 · 失载 {losses} 次
        </div>
        <span id={description} hidden>
          {guidance}
        </span>
      </section>
    </div>
  )
}
