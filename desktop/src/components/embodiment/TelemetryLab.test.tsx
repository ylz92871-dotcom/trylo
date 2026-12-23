/**
 * NWP-10 acceptance: manifest-driven telemetry charts, honest missing-channel
 * state, one-clock seeking, keyboard stepping, narrow labels, and iteration
 * selection/compare wiring.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EMBODIMENT_ITERATION_CSS, IterationDiff } from './IterationDiff'
import { EMBODIMENT_TELEMETRY_CSS, TelemetryLab } from './TelemetryLab'
import { openReplay, type ReplayReader } from './replay-loader'
import type {
  IterationDiffView,
  ManifestBookmarkV1,
  ReplayEventV1,
  ReplayMetaV1,
  TelemetryLabView,
} from './types'

type FrameSpec = { t: number; values: Record<string, number> }
type ChannelSpec = { unit?: string }

const readers: ReplayReader[] = []

function makeReplay(
  runId: string,
  frames: readonly FrameSpec[],
  channels: Record<string, ChannelSpec> = {},
  events: readonly ReplayEventV1[] = [],
): ReplayReader {
  const names = Object.keys(channels)
  const frameLayout = [
    { field: 'time' as const, count: 1 },
    { field: 'sensorData' as const, count: names.length },
  ]
  const meta: ReplayMetaV1 = {
    schema: 'trylo-embodiment-replay/1',
    runId,
    sceneSha256: 'a'.repeat(64),
    frameCount: frames.length,
    sampleHz: 10,
    dynamicBodyIds: [],
    frameLayout,
    frameStrideBytes: (1 + names.length) * 4,
    channelLayout: names.map((channel, offset) => ({
      channel,
      field: 'sensorData',
      offset,
      dim: 1,
      unit: channels[channel]?.unit ?? '',
    })),
    sparseEvents: [...events],
    contactFrames: [],
  }
  const buffer = new ArrayBuffer(frames.length * meta.frameStrideBytes)
  const floats = new Float32Array(buffer)
  frames.forEach((frame, row) => {
    const base = row * (1 + names.length)
    floats[base] = frame.t
    names.forEach((channel, offset) => {
      floats[base + 1 + offset] = frame.values[channel] ?? Number.NaN
    })
  })
  const reader = openReplay(meta, buffer)
  readers.push(reader)
  return reader
}

function frames(count = 8): FrameSpec[] {
  return Array.from({ length: count }, (_, index) => ({
    t: index / 10,
    values: {
      angle: index,
      rate: index * 0.5,
      command: index * 0.1,
      contact_a: index === 1 || index === 2 || index === 6 || index === 7 ? 1 : 0,
      contact_b: index === 2 || index === 3 || index === 7 ? 1 : 0,
      energy: index,
      peak_torque: [1, 3, 5, 2, 4, 6, 1, 2][index] ?? 0,
      margin: [5, 4, 3, 2, 1, 0.5, 0.4, 0.3][index] ?? 0,
    },
  }))
}

function compareFrames(): FrameSpec[] {
  return Array.from({ length: 5 }, (_, index) => ({
    t: index / 10,
    values: {
      angle: index * 2,
      rate: index * 0.4,
      command: index * 0.2,
      contact_a: index < 2 ? 1 : 0,
      contact_b: index === 3 ? 1 : 0,
      energy: index,
      peak_torque: [1, 2, 3, 4, 5][index] ?? 0,
      margin: [4, 3, 2, 1, 0.5][index] ?? 0,
    },
  }))
}

const channels: Record<string, ChannelSpec> = {
  angle: { unit: 'rad' },
  rate: { unit: 'rad/s' },
  command: { unit: 'rad' },
  contact_a: { unit: 'N' },
  contact_b: { unit: 'N' },
  energy: { unit: 'J' },
  peak_torque: { unit: 'N·m' },
  margin: { unit: 'N' },
}

const labView: TelemetryLabView = {
  kind: 'telemetry-lab',
  id: 'lab',
  title: '通用遥测实验台',
  runId: 'run-a',
  compareRunId: 'run-b',
  charts: [
    {
      id: 'angles',
      title: '关节角与指令',
      type: 'timeseries',
      zeroLine: true,
      series: [
        { channel: 'angle', label: '左前足端接触力测量数值', unit: 'rad', role: 'measured' },
        { channel: 'command', label: '指令角', unit: 'rad', role: 'command' },
      ],
    },
    {
      id: 'phase',
      title: '倾角与角速度相平面',
      type: 'phase-plane',
      xChannel: 'angle',
      zeroLine: true,
      series: [{ channel: 'rate', label: '角速度', unit: 'rad/s', role: 'measured' }],
    },
    {
      id: 'contact',
      title: '足端触地相序',
      type: 'contact-timeline',
      series: [
        { channel: 'contact_a', label: '左足接触', unit: 'N' },
        { channel: 'contact_b', label: '右足接触', unit: 'N' },
      ],
    },
    {
      id: 'summary',
      title: '能量、峰值力矩与断言余量',
      type: 'bar-summary',
      series: [
        { channel: 'energy', label: '能量', unit: 'J', role: 'measured' },
        { channel: 'peak_torque', label: '峰值力矩', unit: 'N·m', role: 'effort' },
        { channel: 'margin', label: '断言余量', unit: 'N', role: 'threshold' },
      ],
    },
  ],
}

const iterationView: IterationDiffView = {
  kind: 'iteration-diff',
  id: 'lineage',
  title: '闭环迭代谱系',
  runIds: ['run-a', 'run-b', 'run-c'],
  summaryRows: [
    { runId: 'run-a', hypothesis: '增大夹持力可避免打滑', change: '把夹持力提高到 2 N', verdict: 'fail', keyMetric: '0.10 N' },
    { runId: 'run-b', hypothesis: '打滑来自指面摩擦不足', change: '换摩擦垫并降低加速度', verdict: 'fail', keyMetric: '0.30 N' },
    { runId: 'run-c', hypothesis: '降低加速度后接触保持稳定', change: '加速度降到 0.5 m/s²', verdict: 'pass', keyMetric: '0.55 N' },
  ],
}

const failEvent: ReplayEventV1 = {
  frame: 3,
  tS: 0.3,
  kind: 'contact_lost',
  label: '左足失载',
  severity: 'fail',
}

afterEach(() => {
  cleanup()
  for (const reader of readers.splice(0)) reader.dispose()
})

function chart(type: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-chart-type="${type}"]`)
  if (found === null) throw new Error(`chart ${type} not rendered`)
  return found
}

function plot(id: string): HTMLElement {
  return screen.getByTestId(`plot-${id}`)
}

function mockBox(element: HTMLElement, width: number, height: number): void {
  Object.defineProperty(element, 'getBoundingClientRect', {
    value: () => ({ left: 0, top: 0, width, height, right: width, bottom: height, x: 0, y: 0, toJSON: () => ({}) }),
  })
  Object.defineProperty(element, 'setPointerCapture', { value: vi.fn() })
  Object.defineProperty(element, 'hasPointerCapture', { value: vi.fn(() => true) })
}

describe('TelemetryLab charts', () => {
  it('renders declared timeseries, phase plane, contact lanes and bar summary from the manifest', () => {
    const replay = makeReplay('run-a', frames(), channels)
    render(<TelemetryLab view={labView} replay={replay} frameIndex={2} onSeek={vi.fn()} />)

    expect(chart('timeseries').dataset.state).toBe('ready')
    expect(chart('phase-plane').dataset.state).toBe('ready')
    expect(chart('contact-timeline').dataset.state).toBe('ready')
    expect(chart('bar-summary').dataset.state).toBe('ready')

    const timeLegend = within(chart('timeseries')).getByTestId('chart-angles-legend')
    expect(within(timeLegend).getByTestId('chart-angles-legend-value-0')).toHaveTextContent('2.00rad')
    expect(within(timeLegend).getByTestId('chart-angles-legend-value-1')).toHaveTextContent('0.200rad')

    expect(within(chart('timeseries')).getByTestId('chart-angles-legend-value-0').textContent).toBe('2.00rad')
    expect(chart('timeseries').querySelector('.embodiment-chart__zero')).not.toBeNull()
    expect(chart('timeseries').querySelector('.embodiment-chart__line[data-series-index="0"]')?.getAttribute('d')).not.toBe('')

    expect(within(chart('phase-plane')).getByTestId('phase-point-0')).toBeInTheDocument()
    expect(chart('phase-plane').querySelectorAll('.embodiment-chart__contact')).toHaveLength(0)
    expect(chart('contact-timeline').querySelectorAll('rect.embodiment-chart__contact:not([data-compare])')).toHaveLength(4)
    expect(within(chart('bar-summary')).getByTestId('bar-summary-0')).toHaveTextContent('末帧 7.00')
    expect(within(chart('bar-summary')).getByTestId('bar-summary-1')).toHaveTextContent('峰值 6.00')
    expect(within(chart('bar-summary')).getByTestId('bar-summary-2')).toHaveTextContent('最小值 0.300')
  })

  it('highlights the current phase point and seeks to the nearest recorded point', () => {
    const replay = makeReplay('run-a', frames(), channels)
    const onSeek = vi.fn()
    render(<TelemetryLab view={labView} replay={replay} frameIndex={4} onSeek={onSeek} />)
    const target = plot('phase')
    mockBox(target, 200, 100)
    const point = within(chart('phase-plane')).getByTestId('phase-point-0')
    expect(Number(point.getAttribute('cx'))).toBeGreaterThan(0)
    expect(Number(point.getAttribute('cy'))).toBeGreaterThan(0)

    // Frame 2: x = 2 of 0..7, y = 1 of 0..3.5.
    fireEvent.pointerDown(target, {
      button: 0,
      isPrimary: true,
      pointerId: 1,
      clientX: (2 / 7) * 200,
      clientY: (1 - 1 / 3.5) * 100,
    })
    expect(onSeek).toHaveBeenLastCalledWith(2)
  })

  it('maps chart drags, bookmarks and keyboard to the one onSeek callback', () => {
    const replay = makeReplay('run-a', frames(), channels)
    const onSeek = vi.fn()
    const bookmarks: ManifestBookmarkV1[] = [
      { label: '侧向冲击', tS: 0.35, severity: 'warn', note: '冲击注入' },
    ]
    const { rerender } = render(
      <TelemetryLab view={labView} replay={replay} frameIndex={2} onSeek={onSeek} bookmarks={bookmarks} />,
    )
    const target = plot('angles')
    mockBox(target, 200, 100)
    fireEvent.pointerDown(target, { button: 0, isPrimary: true, pointerId: 1, clientX: 150 })
    expect(onSeek).toHaveBeenLastCalledWith(5)

    fireEvent.pointerMove(target, { pointerId: 1, clientX: 20 })
    expect(onSeek).toHaveBeenLastCalledWith(1)

    fireEvent.keyDown(target, { key: 'ArrowRight' })
    expect(onSeek).toHaveBeenLastCalledWith(3)
    fireEvent.keyDown(target, { key: 'ArrowLeft' })
    expect(onSeek).toHaveBeenLastCalledWith(1)
    fireEvent.keyDown(target, { key: 'Home' })
    expect(onSeek).toHaveBeenLastCalledWith(0)
    fireEvent.keyDown(target, { key: 'End' })
    expect(onSeek).toHaveBeenLastCalledWith(7)

    fireEvent.click(screen.getByTestId('bookmark-0'))
    expect(screen.getByTestId('bookmark-0').dataset.severity).toBe('warn')
    expect(onSeek).toHaveBeenLastCalledWith(3)

    const playhead = within(chart('timeseries')).getByTestId('chart-angles-playhead')
    expect(parseFloat(playhead.style.left)).toBeCloseTo((2 / 7) * 100, 4)
    rerender(<TelemetryLab view={labView} replay={replay} frameIndex={5} onSeek={onSeek} bookmarks={bookmarks} />)
    expect(parseFloat(within(chart('timeseries')).getByTestId('chart-angles-playhead').style.left)).toBeCloseTo((5 / 7) * 100, 4)
    expect(onSeek).toHaveBeenCalledTimes(7)
  })

  it('draws the earlier iteration as a dashed, progress-aligned overlay', () => {
    const replay = makeReplay('run-a', frames(), channels)
    const compare = makeReplay('run-b', compareFrames(), channels)
    render(
      <TelemetryLab view={labView} replay={replay} compareReplay={compare} frameIndex={3} onSeek={vi.fn()} />,
    )
    expect(chart('timeseries').querySelector('.embodiment-chart__line[data-compare="true"]')).not.toBeNull()
    expect(chart('phase-plane').querySelector('.embodiment-chart__line[data-compare="true"]')).not.toBeNull()
    expect(chart('contact-timeline').querySelector('rect[data-compare="true"]')).not.toBeNull()
    expect(chart('bar-summary').querySelectorAll('.embodiment-chart__bar-compare')).toHaveLength(3)
    expect(chart('bar-summary').querySelector('.embodiment-chart__bar-zero.embodiment-chart__zero')).not.toBeNull()
    expect(within(chart('timeseries')).getByTestId('chart-angles-legend-compare-0')).toHaveTextContent('前 4.00')
    expect(screen.getByRole('region', { name: '通用遥测实验台 遥测实验台' }).textContent).toContain('对比 run-b')
  })

  it('does not overlay a compare replay whose runId contradicts the manifest', () => {
    const replay = makeReplay('run-a', frames(), channels)
    const wrong = makeReplay('run-c', compareFrames(), channels)
    render(<TelemetryLab view={labView} replay={replay} compareReplay={wrong} frameIndex={3} onSeek={vi.fn()} />)
    expect(chart('timeseries').querySelector('[data-compare="true"]')).toBeNull()
    expect(screen.getByText(/不一致，未叠加/)).toHaveTextContent('对比回放 run-c 与清单 compareRunId run-b 不一致')
  })

  it('shows missing channels as unavailable or partial without inventing samples', () => {
    const replay = makeReplay('run-a', frames(), channels)
    const missingView: TelemetryLabView = {
      ...labView,
      charts: [
        {
          id: 'absent',
          title: '缺失通道图',
          type: 'timeseries',
          series: [{ channel: 'not_in_replay', label: '不存在的通道', unit: 'N' }],
        },
        {
          id: 'mixed',
          title: '部分通道图',
          type: 'timeseries',
          series: [
            { channel: 'angle', label: '已有角度', unit: 'rad' },
            { channel: 'also_missing', label: '缺失角度', unit: 'rad' },
          ],
        },
        {
          id: 'no-axis',
          title: '缺失横轴相图',
          type: 'phase-plane',
          xChannel: 'missing_axis',
          series: [{ channel: 'rate', label: '角速度', unit: 'rad/s' }],
        },
      ],
    }
    render(<TelemetryLab view={missingView} replay={replay} frameIndex={1} onSeek={vi.fn()} />)
    const absent = chart('timeseries')
    expect(absent.dataset.state).toBe('unavailable')
    expect(within(absent).getByTestId('chart-absent-empty')).toHaveTextContent('缺失通道 not_in_replay')
    expect(absent.querySelector('.embodiment-chart__line')).toBeNull()
    expect(absent.querySelector('.embodiment-chart__zero')).toBeNull()

    const mixed = document.querySelector<HTMLElement>('[data-chart-id="mixed"]')
    if (mixed === null) throw new Error('mixed chart missing')
    expect(mixed.dataset.state).toBe('partial')
    expect(mixed.querySelector('.embodiment-chart__note')?.textContent).toContain('缺失通道 also_missing')
    expect(mixed.querySelector('.embodiment-chart__line[data-series-index="0"]')?.getAttribute('d')).not.toBe('')

    const noAxis = document.querySelector<HTMLElement>('[data-chart-id="no-axis"]')
    if (noAxis === null) throw new Error('phase chart missing')
    expect(noAxis.dataset.state).toBe('unavailable')
    expect(noAxis.textContent).toContain('缺失 x 通道 missing_axis')
  })

  it('keeps short labels and separate numeric columns at 380/480 px and full labels wider', () => {
    const replay = makeReplay('run-a', frames(), channels)
    const { rerender } = render(
      <TelemetryLab view={labView} replay={replay} frameIndex={0} onSeek={vi.fn()} width={380} />,
    )
    expect(screen.getByRole('region', { name: '通用遥测实验台 遥测实验台' }).dataset.narrow).toBe('true')
    const legend = within(chart('timeseries')).getByTestId('chart-angles-legend')
    const label = within(legend).getByText('左前足端接触力测量…')
    expect(label).toHaveAttribute('title', '左前足端接触力测量数值')
    expect(within(legend).getByTestId('chart-angles-legend-value-0')).toHaveTextContent('0.000rad')

    rerender(<TelemetryLab view={labView} replay={replay} frameIndex={0} onSeek={vi.fn()} width={480} />)
    expect(document.querySelector<HTMLElement>('[data-view-id="lab"]')?.dataset.narrow).toBe('true')
    rerender(<TelemetryLab view={labView} replay={replay} frameIndex={0} onSeek={vi.fn()} width={760} />)
    expect(document.querySelector<HTMLElement>('[data-view-id="lab"]')?.dataset.narrow).toBe('false')
    expect(within(chart('timeseries')).getByText('左前足端接触力测量数值')).toBeInTheDocument()

    expect(EMBODIMENT_TELEMETRY_CSS).toContain('text-overflow:ellipsis')
    expect(EMBODIMENT_TELEMETRY_CSS).toContain('white-space:nowrap')
    expect(EMBODIMENT_TELEMETRY_CSS).toContain('grid-template-columns:8px minmax(0,1fr) auto auto')
  })

  it('keeps the zero baseline token above 3:1 contrast in both themes and separate from the grid', () => {
    expect(EMBODIMENT_TELEMETRY_CSS).toMatch(/\.embodiment-chart__zero\{stroke:var\(--fg-muted\);stroke-opacity:1/)
    const css = readFileSync(resolve(process.cwd(), 'src/styles/tokens.css'), 'utf8')
    const light = block(css, /^:root\s*\{([\s\S]*?)\}/m)
    const dark = block(css, /^:root\[data-theme='dark'\]\s*\{([\s\S]*?)\}/m)
    for (const tokens of [light, { ...light, ...dark }]) {
      const foreground = tokenValue(tokens, '--fg-muted')
      for (const background of ['--ink-deep', '--ink-surface', '--surface-card']) {
        expect(contrast(tokenValue(tokens, background), foreground)).toBeGreaterThanOrEqual(3)
      }
    }
  })
})

function block(css: string, pattern: RegExp): Record<string, string> {
  const match = pattern.exec(css)
  if (match?.[1] === undefined) throw new Error('token block missing')
  const tokens: Record<string, string> = {}
  for (const line of match[1].split(';')) {
    const [name, value] = line.split(':')
    if (name !== undefined && value !== undefined) tokens[name.trim()] = value.trim()
  }
  return tokens
}

function tokenValue(tokens: Record<string, string>, name: string): string {
  const initial = tokens[name]
  if (initial === undefined) throw new Error(`token ${name} missing`)
  let value: string = initial
  for (let depth = 0; depth < 4 && value.startsWith('var('); depth += 1) {
    const inner = value.slice(4, -1).split(',')[0]?.trim() ?? ''
    value = tokens[inner] ?? value
  }
  if (!/^#[0-9a-f]{6}$/i.test(value)) throw new Error(`token ${name} is not a hex color: ${value}`)
  return value
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16) / 255)
  const linear = channels.map((value) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
  )
  return 0.2126 * (linear[0] ?? 0) + 0.7152 * (linear[1] ?? 0) + 0.0722 * (linear[2] ?? 0)
}

function contrast(first: string, second: string): number {
  const a = luminance(first)
  const b = luminance(second)
  const lighter = Math.max(a, b)
  const darker = Math.min(a, b)
  return (lighter + 0.05) / (darker + 0.05)
}

describe('IterationDiff', () => {
  const events: Record<string, readonly ReplayEventV1[]> = {
    'run-b': [failEvent, { frame: 5, tS: 0.5, kind: 'slip', label: '打滑警告', severity: 'warn' }],
    'run-c': [{ frame: 7, tS: 0.7, kind: 'contact', label: '接触保持', severity: 'pass' }],
  }

  it('shows the hypothesis → change → verdict → metric lineage and switches run or compare', () => {
    const onSelectRun = vi.fn()
    const onCompareRun = vi.fn()
    render(
      <IterationDiff
        view={iterationView}
        activeRunId="run-a"
        compareRunId="run-c"
        onSelectRun={onSelectRun}
        onCompareRun={onCompareRun}
        eventsByRun={events}
      />,
    )
    const first = screen.getByTestId('iteration-select-0')
    expect(first).toHaveTextContent('增大夹持力可避免打滑')
    expect(first).toHaveTextContent('改版：把夹持力提高到 2 N')
    expect(first).toHaveTextContent('未通过')
    expect(first).toHaveTextContent('指标：0.10 N')
    expect(screen.getByTestId('iteration-select-1')).toHaveTextContent('Δ +0.200 N')
    expect(screen.getByTestId('iteration-select-2')).toHaveTextContent('通过')

    fireEvent.click(screen.getByTestId('iteration-select-1'))
    expect(onSelectRun).toHaveBeenLastCalledWith('run-b')

    fireEvent.click(screen.getByTestId('iteration-compare-2'))
    expect(onCompareRun).toHaveBeenLastCalledWith(undefined)
    fireEvent.click(screen.getByTestId('iteration-compare-1'))
    expect(onCompareRun).toHaveBeenLastCalledWith('run-b')
    expect(document.querySelector<HTMLElement>('[data-run-id="run-c"]')?.dataset.compare).toBe('true')
  })

  it('opens recorded failure evidence through the session-owner seek or falls back to selection', () => {
    const onSelectRun = vi.fn()
    const onOpenEvidence = vi.fn()
    const { rerender } = render(
      <IterationDiff
        view={iterationView}
        activeRunId="run-a"
        onSelectRun={onSelectRun}
        onCompareRun={vi.fn()}
        eventsByRun={events}
        onOpenEvidence={onOpenEvidence}
      />,
    )
    expect(screen.getByTestId('iteration-evidence-1-0')).toHaveTextContent('左足失载')
    fireEvent.click(screen.getByTestId('iteration-evidence-1-0'))
    expect(onOpenEvidence).toHaveBeenCalledWith('run-b', 3, 0.3)

    rerender(
      <IterationDiff
        view={iterationView}
        activeRunId="run-a"
        onSelectRun={onSelectRun}
        onCompareRun={vi.fn()}
        eventsByRun={events}
      />,
    )
    fireEvent.click(screen.getByTestId('iteration-evidence-1-1'))
    expect(onSelectRun).toHaveBeenLastCalledWith('run-b')
  })

  it('states honestly when event replay is absent or a round has no failure events', () => {
    const first = render(
      <IterationDiff view={iterationView} activeRunId="run-a" onSelectRun={vi.fn()} onCompareRun={vi.fn()} />,
    )
    expect(within(first.container).getAllByText('事件回放尚未载入，无法列出证据书签')).toHaveLength(3)
    first.unmount()

    const second = render(
      <IterationDiff view={iterationView} activeRunId="run-a" onSelectRun={vi.fn()} onCompareRun={vi.fn()} eventsByRun={{}} />,
    )
    expect(within(second.container).getAllByText('本轮记录中没有失败或警告事件')).toHaveLength(3)
  })

  it('switches to one column below 560 px without horizontal overflow rules', () => {
    const { rerender } = render(
      <IterationDiff view={iterationView} activeRunId="run-a" onSelectRun={vi.fn()} onCompareRun={vi.fn()} width={380} />,
    )
    expect(document.querySelector<HTMLElement>('[data-view-id="lineage"]')?.dataset.narrow).toBe('true')
    expect(EMBODIMENT_ITERATION_CSS).toContain("grid-template-areas:'main' 'actions' 'evidence'")
    rerender(<IterationDiff view={iterationView} activeRunId="run-a" onSelectRun={vi.fn()} onCompareRun={vi.fn()} width={760} />)
    expect(document.querySelector<HTMLElement>('[data-view-id="lineage"]')?.dataset.narrow).toBe('false')
  })
})

describe('contract hygiene', () => {
  it('does not name historical task fields in the new components', () => {
    const source = [
      resolve(process.cwd(), 'src/components/embodiment/TelemetryLab.tsx'),
      resolve(process.cwd(), 'src/components/embodiment/IterationDiff.tsx'),
    ].map((path) => readFileSync(path, 'utf8'))
    const forbidden = /block_mm|tray_inner_mm|finger_offsets_mm|BAR_Z_MM|links_mm|bar_mm/
    for (const text of source) expect(text).not.toMatch(forbidden)
  })
})
