/**
 * NWP-13 unit boundary for the publish result card.
 *
 * These tests own the projection rules: exact tool identity, a finished and
 * untruncated row, the host-locked badge winning over the proposed manifest,
 * and a seed that carries only paths. Opening the rail itself is proved in the
 * AppShell composition test; here the context is a spy.
 */
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  EmbodimentMessage,
  embodimentMessages,
  readEmbodimentCard,
} from './EmbodimentMessage'
import { PhysicalPreviewContext } from '../physical-design/physical-preview'
import { WorkspaceNavigationContext } from '../app-shell/WorkspaceNavigationContext'
import { withBodyResults, withEmbodimentResults } from '../physical-design/BodyToolResult'
import type { ToolMessage } from '../chat/types'
import type { EmbodimentSeed } from './types'

const WORKSPACE = 'D:/task'
const PREVIEW_ID = 'nwp13-arm'
const MANIFEST_PATH = `.trylo/out/embodiment/previews/${PREVIEW_ID}.json`
const RUN_RECEIPT = '.trylo/out/embodiment/runs/run-a/receipt.json'

function manifest(overrides: Record<string, unknown> = {}) {
  return {
    schema: 'trylo-embodiment-preview/1',
    previewId: PREVIEW_ID,
    title: '两杆搬运具身验证',
    subtitle: 'NWP-13 fixture',
    domainTag: '结构搬运',
    layout: 'single',
    primaryViewId: 'view-3d',
    views: [{ kind: 'universal-3d', id: 'view-3d', title: '通用三维', runId: 'run-a' }],
    bookmarks: [{ label: '接触临界', tS: 0.4, severity: 'warn' }],
    truthBadge: {
      hasSimulatedEvidence: true,
      hasCustomArtifacts: false,
      verdict: 'pass',
      receiptPaths: [RUN_RECEIPT],
    },
    ...overrides,
  }
}

function receipt(overrides: Record<string, unknown> = {}) {
  return {
    schema: 'trylo-embodiment-preview-receipt/1',
    previewId: PREVIEW_ID,
    path: MANIFEST_PATH,
    title: '两杆搬运具身验证',
    layout: 'single',
    primaryViewId: 'view-3d',
    viewKinds: ['universal-3d'],
    runIds: ['run-a'],
    truthBadge: {
      hasSimulatedEvidence: true,
      hasCustomArtifacts: false,
      verdict: 'pass',
      receiptPaths: [RUN_RECEIPT],
    },
    iterations: 1,
    previewSha256: 'e'.repeat(64),
    ...overrides,
  }
}

function publish(options: {
  manifest?: unknown
  receipt?: unknown
  tool?: string
  input?: Record<string, unknown>
  message?: Partial<ToolMessage>
} = {}): ToolMessage {
  const proposal = options.manifest ?? manifest()
  const body = options.receipt ?? receipt()
  return {
    kind: 'tool',
    role: 'assistant',
    id: 'publish-1',
    createdAt: 1,
    status: 'done',
    summary: '已发布仿真预览',
    tool: options.tool ?? 'mcp__trylo-embodiment__embodiment_publish_preview',
    input: options.input ?? { manifest: proposal },
    outputText: typeof body === 'string' ? body : JSON.stringify(body),
    ...options.message,
  }
}

function wrapped(manifestValue: unknown = manifest(), arguments_?: Record<string, unknown>) {
  return publish({
    tool: 'mcp_call_tool',
    input: { name: 'mcp__trylo-embodiment__embodiment_publish_preview', arguments: arguments_ ?? { manifest: manifestValue } },
  })
}

function renderCard(message: ToolMessage = publish()) {
  const open = vi.fn<[unknown], void>()
  const utils = render(
    <WorkspaceNavigationContext.Provider
      value={{
        workspaces: [{ id: 'ws', root: WORKSPACE, name: 'trylo' }],
        currentWorkspaceId: 'ws',
        onSwitchWorkspace: () => undefined,
        onOpenFolder: () => undefined,
      }}
    >
      <PhysicalPreviewContext.Provider value={open}>
        <EmbodimentMessage message={message} />
      </PhysicalPreviewContext.Provider>
    </WorkspaceNavigationContext.Provider>,
  )
  return { ...utils, open }
}

function rejectedRow(message: ToolMessage) {
  const row = <div key="raw">原始工具行</div>
  const { container } = render(withEmbodimentResults([message], row))
  expect(container.querySelector('.embodiment-chat')).toBeNull()
  expect(screen.getByText('原始工具行')).toBeInTheDocument()
}

afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('publish row projection', () => {
  it('shows the host-locked badge, verdict, iterations and primary modality', () => {
    renderCard()
    expect(screen.getByRole('region', { name: '仿真预览结果' })).toBeInTheDocument()
    expect(screen.getByText('两杆搬运具身验证')).toBeInTheDocument()
    expect(screen.getByText('结构搬运')).toBeInTheDocument()
    expect(screen.getByText('物理实测')).toBeInTheDocument()
    expect(screen.getByText('判定 · 通过')).toBeInTheDocument()
    expect(screen.getByText('1 轮迭代')).toBeInTheDocument()
    expect(screen.getByText('通用三维')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '打开仿真预览' })).toBeEnabled()
  })

  it('keeps the proposal out of the badge: only the receipt can claim a verdict', () => {
    renderCard(publish({ receipt: receipt({ truthBadge: {
      hasSimulatedEvidence: true,
      hasCustomArtifacts: false,
      verdict: 'fail',
      receiptPaths: [RUN_RECEIPT],
    } }) }))
    expect(screen.getByText('判定 · 未通过')).toBeInTheDocument()
    expect(screen.queryByText('判定 · 通过')).toBeNull()
  })

  it('keeps the original row and appends exactly one card', () => {
    const row = <div key="raw">原始工具行</div>
    render(withEmbodimentResults([publish()], row))
    expect(screen.getByText('原始工具行')).toBeInTheDocument()
    expect(screen.getAllByRole('region', { name: '仿真预览结果' })).toHaveLength(1)
    expect(withBodyResults).toBe(withEmbodimentResults)
  })

  it.each([
    ['a running row', publish({ message: { status: 'running' } })],
    ['a failed row', publish({ message: { outputError: 'engine crashed' } })],
    ['a truncated row', publish({ message: { truncated: true } })],
    ['another embodiment tool', publish({ tool: 'mcp__trylo-embodiment__embodiment_rerun_run' })],
    ['a suffixed publish name', publish({ tool: 'mcp__trylo-embodiment__embodiment_publish_preview_v2' })],
    ['a body tool', publish({ tool: 'mcp__trylo-body__study_bodies' })],
    ['a wrapper with extra keys', publish({ tool: 'mcp_call_tool', input: { name: 'mcp__trylo-embodiment__embodiment_publish_preview', arguments: { manifest: manifest() }, extra: 1 } })],
    ['a manifest with a forged badge', publish({ manifest: manifest({ truthBadge: { hasSimulatedEvidence: false, hasCustomArtifacts: false, receiptPaths: [RUN_RECEIPT] } }) })],
    ['a receipt for another preview', publish({ receipt: receipt({ previewId: 'other-preview' }) })],
    ['a receipt outside the preview root', publish({ receipt: receipt({ path: '.trylo/out/embodiment/previews/other.json' }) })],
    ['a receipt with a bad digest', publish({ receipt: receipt({ previewSha256: 'zzz' }) })],
    ['a receipt with an unregistered primary view', publish({ receipt: receipt({ primaryViewId: 'view-missing' }) })],
    ['a receipt with a negative iteration count', publish({ receipt: receipt({ iterations: -1 }) })],
    ['an unreadable output', publish({ receipt: '{not json' })],
  ])('leaves the raw row for %s', (_label, message) => {
    rejectedRow(message)
  })

  it('refuses two copies that disagree about the same preview', () => {
    const message = publish({ message: { outputContent: [
      { type: 'structured', value: receipt({ previewSha256: 'f'.repeat(64) }) },
    ] } })
    rejectedRow(message)
  })

  it('accepts a structured copy that agrees with the text copy', () => {
    const message = publish({ message: { outputContent: [{ type: 'structured', value: receipt() }] } })
    renderCard(message)
    expect(screen.getByText('两杆搬运具身验证')).toBeInTheDocument()
  })

  it('unwraps the provider wrapper only for the exact publish identity', () => {
    expect(readEmbodimentCard(wrapped())?.manifest.previewId).toBe(PREVIEW_ID)
    expect(readEmbodimentCard(publish({ tool: 'mcp_call_tool', input: { name: 'mcp__trylo-body__study_bodies', arguments: { manifest: manifest() } } }))).toBeUndefined()
  })

  it('keeps the latest copy of a repeated row id', () => {
    const first = publish({ message: { id: 'same' } })
    const second = publish({
      message: { id: 'same' },
      manifest: manifest({ title: '更新后的搬运验证' }),
      receipt: receipt({ title: '更新后的搬运验证' }),
    })
    expect(embodimentMessages([first, second])).toHaveLength(1)
    render(withEmbodimentResults([first, second], <div key="raw">原始工具行</div>))
    expect(screen.getAllByRole('region', { name: '仿真预览结果' })).toHaveLength(1)
    expect(screen.getByText('更新后的搬运验证')).toBeInTheDocument()
    expect(screen.queryByText('两杆搬运具身验证')).toBeNull()
  })
})

describe('shared rail handoff', () => {
  it('hands a read-only seed with the locked badge and no recompute', () => {
    const { open } = renderCard()
    fireEvent.click(screen.getByRole('button', { name: '打开仿真预览' }))
    expect(open).toHaveBeenCalledTimes(1)
    const request = open.mock.calls[0]?.[0] as { embodiment: EmbodimentSeed } | undefined
    expect(request?.embodiment.schema).toBe('trylo-embodiment-seed/1')
    expect(request?.embodiment.previewId).toBe(PREVIEW_ID)
    expect(request?.embodiment.workspaceRoot).toBe(WORKSPACE)
    expect(request?.embodiment.manifestPath).toBe(MANIFEST_PATH)
    expect(request?.embodiment.manifest.truthBadge.verdict).toBe('pass')
    expect(request?.embodiment.manifest.views).toHaveLength(1)
  })

  it('cannot open without a workspace root and says why', () => {
    render(
      <PhysicalPreviewContext.Provider value={vi.fn<[unknown], void>()}>
        <EmbodimentMessage message={publish()} />
      </PhysicalPreviewContext.Provider>,
    )
    const button = screen.getByRole('button', { name: '打开仿真预览' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('title', '当前窗口没有可用的预览栏或工作区')
  })
})
