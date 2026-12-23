import '@testing-library/jest-dom/vitest'
import { forwardRef, type ReactNode } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { MessageList } from '../chat/MessageList'
import { applyEvents } from '../chat/events'
import { TryloV1EventAdapter } from '../../host-adapter/trylo-v1-event-adapter'
import { readBodyResult } from './body-result'
import { originalExperiment } from './body-result-input'
import { withBodyResults } from './BodyToolResult'
import { PhysicalPreviewContext, usePhysicalPreview } from './physical-preview'
import { runSimulation } from './simulation-client'
import { runChain } from './synthesis/client'
import { makeChainRun } from './synthesis/fixtures.test-support'
import type { ChainResult } from './synthesis/types'
import type { ChatMessage, ToolMessage } from '../chat/types'
import { DEFAULT_EXPERIMENT } from './types'

afterEach(cleanup)
// Keep cold module compilation outside the DOM assertion timeout.
beforeAll(async () => { await import('./SimulationDialog') })

// jsdom has no layout for the scroll viewport. Keep the production row
// projection, grouping, disclosure and report components intact.
vi.mock('react-virtuoso', () => ({
  Virtuoso: forwardRef(function Viewport(
    {
      data,
      itemContent,
    }: { data: unknown[]; itemContent: (i: number, item: unknown) => ReactNode },
    _ref,
  ) {
    return <>{data.map((item, i) => itemContent(i, item))}</>
  }),
}))

const request: ChatMessage = {
  kind: 'text',
  role: 'user',
  createdAt: 1,
  id: 'turn',
  text: '搬运方块',
}

vi.mock('./simulation-client', () => ({ runSimulation: vi.fn() }))
vi.mock('./BodyScene', () => ({ BodyScene: () => null }))
vi.mock('./synthesis/client', async importOriginal => {
  const actual = await importOriginal<typeof import('./synthesis/client')>()
  return { ...actual, runChain: vi.fn() }
})
const scope = 'MuJoCo simulation only. Fresh world per trial. No device or persistent learning.'
const result = {
  scope,
  task: DEFAULT_EXPERIMENT.task,
  attempts: [],
  reason: 'missing_observation',
  verdict: 'unknown',
}

function call(overrides: Partial<ToolMessage> = {}): ToolMessage {
  return {
    kind: 'tool',
    id: 'run',
    role: 'assistant',
    createdAt: 2,
    turnId: request.id,
    status: 'done',
    tool: 'mcp__trylo-body__simulate_body',
    summary: '{}',
    outputText: JSON.stringify(result),
    ...overrides,
  }
}

const success = {
  id: '1-2677ea5b40aff680',
  choice: 'lowest_feasible_cost',
  body: {
    axes: 'xz',
    span_mm: 220,
    opening_mm: 42,
    grip_force_n: 1,
    pad_friction: 1.1,
    rail_y_mm: 0,
  },
  verdict: 'pass',
  reason: 'verified',
  final_mm: [80, 0, 15],
}
const attempt = { ...success, metrics: { hold_ms: 400, min_margin_mm: 30, peak_bottom_mm: 45 } }
const single = {
  scope,
  task: result.task,
  verdict: 'pass',
  reason: 'verified',
  attempts: [attempt],
}

it('reopens an optimization request only with its original task and an explicit boolean', () => {
  const input = { task: result.task, optimize: true }
  expect(originalExperiment(call({ input }), result.task)).toEqual(DEFAULT_EXPERIMENT)
  expect(originalExperiment(call({ input: { ...input, optimize: 'yes' } }), result.task)).toBeUndefined()
})
const series = {
  scope,
  episodes: [
    { episode: 1, withdraw: [], verdict: 'pass', reason: 'verified', attempts: [success] },
  ],
  learning: {
    scope: 'One session',
    advisory_only: true,
    rules: [],
    conflicts: [],
    revoked_ids: [],
    revoked_pairs: [],
    disputed_ids: [],
    unknown_ids: [],
    evidence_ids: [],
  },
}

function projected(truncated: boolean) {
  const adapter = new TryloV1EventAdapter()
  const tool = { toolCallId: 't1', name: 'mcp__trylo-body__simulate_body' }
  const lines = [
    { type: 'tool_use', ...tool, input: { task: single.task } },
    {
      type: 'tool_result',
      ...tool,
      status: 'succeeded',
      output: JSON.stringify(single),
      truncated,
    },
  ]
  return applyEvents(
    [request],
    lines.flatMap((event) => adapter.feed(JSON.stringify(event))),
  )
}

describe.each(['code', 'work'] as const)('%s simulation results', (surface) => {
  it('opens the original task in the shared form and waits for a new user action', async () => {
    vi.mocked(runSimulation).mockClear()
    const task = { start_mm: [-73, 2], target_mm: [80, 0], mass_g: 86 }
    const input = { task, world: { reverse_x: true }, stock: { axes: ['xyz'] }, output: 'model' }
    const message = call({
      ...(surface === 'code'
        ? { input }
        : { tool: 'mcp_call_tool', input: { name: call().tool, arguments: input } }),
      outputText: JSON.stringify({ ...result, task: { ...result.task, ...task } }),
    })
    render(<MessageList surface={surface} messages={[request, message]} />)
    fireEvent.click(screen.getByRole('button', { name: '用这些参数打开仿真' }))
    const start = await screen.findByRole('button', { name: '运行仿真' })
    expect(start).toBeEnabled()
    expect(screen.getByRole('spinbutton', { name: '起点 X (mm)' })).toHaveValue(-73)
    expect(runSimulation).not.toHaveBeenCalled()
    vi.mocked(runSimulation).mockReturnValueOnce(new Promise(() => {}))
    fireEvent.click(start)
    expect(runSimulation).toHaveBeenCalledWith(
      {
        task: { ...result.task, ...task },
        stock: { ...DEFAULT_EXPERIMENT.stock, axes: ['xyz'] },
        world: { ...DEFAULT_EXPERIMENT.world, reverse_x: true },
      },
      expect.any(AbortSignal),
    )
    fireEvent.click(screen.getByRole('button', { name: '关闭搬运仿真' }))
  })

  it('preserves truncation through the CLI adapter and renders legacy results without current data', () => {
    const partial = projected(true)
    expect(partial.at(-1)).toMatchObject({ status: 'done', truncated: true })
    const view = render(<MessageList surface={surface} messages={partial} />)
    expect(screen.queryByText('搬运完成')).toBeNull()
    view.rerender(<MessageList surface={surface} messages={projected(false)} />)
    const report = screen.getByRole('region', { name: '搬运仿真结果' })
    const row = within(report).getByRole('button', { name: /通过/ })
    fireEvent.click(row)
    expect(row).toHaveAttribute('aria-expanded', 'true')
    expect(within(report).getByText('45 mm')).toBeVisible()
    expect(within(report).queryByText('驱动估算')).toBeNull()
    view.rerender(<MessageList surface={surface} messages={[request]} />)
    expect(screen.queryByText('搬运完成')).toBeNull()
  })

  it('shows one report for matching text and structured data in a wrapped series call', () => {
    const message = call({
      tool: 'mcp_call_tool',
      input: { name: 'mcp__trylo-body__study_bodies', arguments: { episodes: [{}] } },
      outputText: JSON.stringify(series),
      outputContent: [{ type: 'structured', value: series }],
    })
    render(
      <MessageList surface={surface} messages={[request, message]} reasoningDisplayMode="side" />,
    )
    expect(screen.getByRole('region', { name: '多任务仿真结果' })).toHaveTextContent('经验依据')
    expect(screen.queryByText('用这些参数打开仿真')).toBeNull()
  })

  it.each(['inline', 'side'] as const)('keeps one report outside the %s process', async (mode) => {
    render(
      <MessageList surface={surface} messages={[request, call()]} reasoningDisplayMode={mode} />,
    )
    const region = screen.getByRole('region', { name: '搬运仿真结果' })
    expect(region).toBeVisible()
    const raw = within(region).getByText('原始输出')
    fireEvent.click(raw)
    expect(await within(region).findByText(/"missing_observation"/)).toBeVisible()
  })
})

describe('body tool evidence', () => {
  it('copies defaults for omitted fields but preserves empty inventory and genuine zeroes', () => {
    const task = { start_mm: [-80, 0], target_mm: [80, 0] }
    const world = { offset_mm: [0, -8, 8], friction_scale: 0.22, reverse_y: true }
    const stock = { axes: [], pad_frictions: [0.35] }
    const input = { task, world, stock, output: 'summary' }
    const original = originalExperiment(call({ input }), result.task)
    expect(original).toEqual({
      task: result.task,
      world: { ...DEFAULT_EXPERIMENT.world, ...world },
      stock: { ...DEFAULT_EXPERIMENT.stock, ...stock },
    })
    expect(original?.task.start_mm).not.toBe(task.start_mm)
    expect(original?.world.offset_mm).not.toBe(world.offset_mm)
    expect(original?.stock.spans_mm).not.toBe(DEFAULT_EXPERIMENT.stock.spans_mm)
  })

  it('retains the report without suggesting an unverifiable or unsupported rerun', () => {
    const task = result.task
    const view = render(<MessageList messages={[request]} />)
    for (const input of [
      undefined,
      {},
      { task: {} },
      { task: { start_mm: task.start_mm } },
      { task: { ...task, mass_g: 35 } },
      { task: { ...task, target_mm: [80, 9] } },
      { task, stock: { spans_mm: [321] } },
      { task, stock: { axes: ['xy'] } },
      { task, stock: { pad_frictions: [1.2] } },
      { task, stock: { axes: null } },
      { task, stock: { grip_forces_n: [4] } },
      { task, stock: { openings_mm: [45] } },
      { task: { ...task, extra: 'bad' } },
      { task, stock: { custom: true } },
      { task, world: { offset_mm: [0, 0, 9] } },
      { task, world: { blind: 'false' } },
      { task, world: { friction_scale: 0 } },
      { task, world: { automatic: 1 } },
      { task, extra: 'path' },
      { task, output: { file: 'unsafe' } },
    ]) {
      view.rerender(<MessageList messages={[request, call({ input })]} />)
      expect(screen.getByText('缺少观测数据')).toBeVisible()
      expect(screen.queryByText('用这些参数打开仿真')).toBeNull()
    }
  })

  it('accepts content-only history without treating unrelated metadata as results', () => {
    const text = JSON.stringify(single)
    const metadata = { type: 'structured' as const, value: { provider: 'local' } }
    for (const block of [
      { type: 'text' as const, text },
      { type: 'structured' as const, value: single },
    ]) {
      expect(
        readBodyResult(call({ outputText: undefined, outputContent: [metadata, block] })),
      ).toEqual(single)
    }
  })

  it('keeps nonmatching tools, interrupted, partial, conflicting and malformed results on the raw path', () => {
    const inputs: Partial<ToolMessage>[] = [
      { tool: 'mcp__unrelated__simulate_body' },
      { tool: 'mcp__trylo-body__simulate_body_extra' },
      { tool: 'mcp__trylo-body__study_bodies' },
      { tool: 'mcp_call_tool', input: { name: call().tool } },
      { tool: 'mcp_call_tool', input: { name: call().tool, arguments: {}, server: 'other' } },
      { tool: 'mcp_call_tool', input: { name: 'simulate_body', arguments: {} } },
      { tool: 'Bash', input: { name: call().tool, arguments: {} } },
      { status: 'running' },
      { status: 'pending' },
      { status: 'error' },
      { status: 'interrupted' },
      { outputError: 'refused' },
      { outputText: JSON.stringify(result).slice(0, -1) },
      { outputContent: [{ type: 'structured', value: single }] },
    ]
    for (const input of inputs) expect(readBodyResult(call(input))).toBeNull()
    for (const invalid of [
      { scope: 'unrelated' },
      { attempts: [] },
      { reason: 'ambiguous' },
      { attempts: [{ ...attempt, calibration: {} }] },
      { attempts: [{ ...attempt, electrical: { axes: [null] } }] },
      { attempts: [{ ...attempt, metrics: {} }] },
      { attempts: [{ ...attempt, verdict: 'fail', reason: 'slip' }] },
      { attempts: [{ ...attempt, metrics: { ...attempt.metrics, hold_ms: 100 } }] },
      { attempts: [{ ...attempt, metrics: { ...attempt.metrics, min_margin_mm: -1 } }] },
    ]) {
      expect(
        readBodyResult(call({ outputText: JSON.stringify({ ...single, ...invalid }) })),
      ).toBeNull()
    }
  })
})

const SYNTHESIS_TOOL = 'mcp__trylo-body__synthesize_body'

function synthesis(overrides: Partial<ToolMessage> = {}): ToolMessage {
  const run = makeChainRun('pivot')
  return call({
    id: 'synthesis',
    tool: SYNTHESIS_TOOL,
    summary: '合成搬运杆',
    input: { task: run.result.task },
    outputText: JSON.stringify(run.result),
    ...overrides,
  })
}

const rawRow = <div role="listitem">原工具行</div>

const RETRY_INPUT = {
  task: { start_mm: [-80, 0], target_mm: [80, 0] },
  resources: { grip_forces_n: [1], hinges: 2 },
  world: { friction_scale: 0.334 },
}

// The recorded exhausted case fails with no grasp, without an unload instant.
function exhaustedResult(): ChainResult {
  const run = makeChainRun('retry')
  const failed = structuredClone(run.result.attempts[0]!)
  failed.reason = 'no_grasp'
  delete failed.metrics.unloaded_at_ms
  return { ...run.result, attempts: [failed], selected_id: null, verdict: 'fail', reason: 'exhausted' }
}

function PreviewHarness({ surface, messages }: { surface: 'code' | 'work'; messages: ChatMessage[] }) {
  const preview = usePhysicalPreview({
    scope: 'conversation',
    previewKey: 'conversation',
    visible: true,
    blocked: false,
    reveal: () => {},
  })
  return (
    <PhysicalPreviewContext.Provider value={preview.open}>
      <MessageList surface={surface} messages={messages} reasoningDisplayMode="inline" />
      {preview.inspection?.content}
    </PhysicalPreviewContext.Provider>
  )
}

describe('synthesis dispatch', () => {
  it('keeps the raw row and renders one card per strict identity', () => {
    render(
      <PhysicalPreviewContext.Provider value={vi.fn()}>
        {withBodyResults([synthesis(), synthesis()], rawRow)}
      </PhysicalPreviewContext.Provider>,
    )
    expect(screen.getAllByRole('region', { name: '身体合成结果' })).toHaveLength(1)
    expect(screen.getByText('原工具行')).toBeVisible()
  })

  it('keeps two distinct synthesis rows', () => {
    render(
      <PhysicalPreviewContext.Provider value={vi.fn()}>
        {withBodyResults([synthesis({ id: 'a' }), synthesis({ id: 'b' })], rawRow)}
      </PhysicalPreviewContext.Provider>,
    )
    expect(screen.getAllByRole('region', { name: '身体合成结果' })).toHaveLength(2)
  })

  it('passes the exact recorded seed in one click', () => {
    const open = vi.fn()
    render(
      <PhysicalPreviewContext.Provider value={open}>
        {withBodyResults([synthesis()], rawRow)}
      </PhysicalPreviewContext.Provider>,
    )
    fireEvent.click(screen.getByRole('button', { name: '打开合成预览' }))
    expect(open).toHaveBeenCalledTimes(1)
    expect(open.mock.calls[0]![0]).toMatchObject({
      synthesis: {
        input: { task: makeChainRun('pivot').result.task },
        recorded: { verdict: 'pass', reason: 'verified' },
      },
    })
  })

  it.each([
    ['truncated', { truncated: true }],
    ['running', { status: 'running' as const }],
    ['a disguised name', { tool: `${SYNTHESIS_TOOL}_extra` }],
  ])('leaves %s on the raw path', (_label, patch) => {
    render(
      <PhysicalPreviewContext.Provider value={vi.fn()}>
        {withBodyResults([synthesis(patch)], rawRow)}
      </PhysicalPreviewContext.Provider>,
    )
    expect(screen.queryByRole('region', { name: '身体合成结果' })).toBeNull()
    expect(screen.getByText('原工具行')).toBeVisible()
  })
})

describe.each(['code', 'work'] as const)('%s synthesis card in the transcript', surface => {
  const scenarios: Array<[string, ToolMessage, string | null]> = [
    ['a passing row', synthesis(), '通过 · 1 次尝试'],
    ['an exhausted row', synthesis({
      input: RETRY_INPUT,
      outputText: JSON.stringify(exhaustedResult()),
    }), '未通过 · 1 次尝试'],
    ['a blind row', synthesis({
      input: { task: makeChainRun('blind').result.task, world: { blind: true } },
      outputText: JSON.stringify(makeChainRun('blind').result),
    }), '无法判定 · 未产生尝试'],
    ['a disguised name', synthesis({ tool: `${SYNTHESIS_TOOL}_extra` }), null],
    ['a truncated row', synthesis({ truncated: true }), null],
  ]

  it.each(scenarios)('keeps %s on its contract path', (_label, message, headline) => {
    render(<PreviewHarness surface={surface} messages={[request, message]} />)
    const card = screen.queryByRole('region', { name: '身体合成结果' })
    if (headline) {
      expect(card).not.toBeNull()
      expect(card!).toHaveTextContent(headline)
      if (headline.startsWith('未通过')) {
        expect(card!).toHaveTextContent('失败依据：第 1 次 未能抓起（no_grasp）')
      }
      if (headline.startsWith('无法判定')) {
        expect(card!).toHaveTextContent('失败依据：观测缺失')
      }
    } else {
      expect(card).toBeNull()
    }
    expect(screen.getByLabelText('执行过程')).toBeVisible()
  })

  it('opens the recorded history without launching a new run', async () => {
    vi.mocked(runChain).mockClear()
    render(<PreviewHarness surface={surface} messages={[request, synthesis()]} />)

    const card = screen.getByRole('region', { name: '身体合成结果' })
    expect(card).toHaveTextContent('通过 · 1 次尝试')
    expect(card).toHaveTextContent('选用 1 杆 170 mm')
    const process = screen.getByLabelText('执行过程')
    expect(process).toBeVisible()
    fireEvent.click(within(process).getByRole('button', { name: /synthesize_body完成/ }))
    const summary = await within(process).findByText('合成搬运杆')
    fireEvent.click(summary.closest('button')!)
    expect(await within(process).findByText('输出')).toBeVisible()
    expect(within(process).getByText(/"verdict":"pass"/)).toBeVisible()

    fireEvent.click(within(card).getByRole('button', { name: '打开合成预览' }))
    const panel = await screen.findByRole(
      'region',
      { name: '身体合成与回放' },
      { timeout: 5000 },
    )
    expect(panel).toHaveAttribute('data-state', 'history')
    expect(within(panel).getAllByText(/历史记录 · 搬运通过/).length).toBeGreaterThan(0)
    expect(runChain).not.toHaveBeenCalled()
  })
})
