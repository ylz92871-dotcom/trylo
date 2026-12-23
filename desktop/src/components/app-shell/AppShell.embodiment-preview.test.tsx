// NWP-13 cross-mode composition: the real AppShell, the shared result card, the
// single PhysicalPreviewContext, the production workbench and the production
// recompute port stay mounted. Only native I/O is replaced — the file reader by
// a fixture workspace and the Service Host transport by a controllable stand-in,
// so correlation, cancellation and unmount cleanup keep their real code paths.
import { useState, type ReactNode } from 'react'
import { createHash, webcrypto } from 'node:crypto'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { loadSettings } from '../../settings/settings-store'
import type { ToolPlatformState } from '../../tooling/use-tool-platform-state'
import type { ToolMessage } from '../chat/types'
import { withEmbodimentResults } from '../physical-design/BodyToolResult'
import { AppShell, type AppShellProps } from './AppShell'

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }))
const assets = vi.hoisted(() => ({ files: new Map<string, Uint8Array>() }))
const openFile = vi.hoisted(() => vi.fn(async () => undefined))

vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: native.listen }))
vi.mock('../../host-adapter/tauri-detect', () => ({ isTauri: () => true }))
vi.mock('../../host-adapter/computer-preview-window', () => ({
  onComputerPreviewClosed: async () => () => {},
  publishComputerPreview: async () => {},
}))
vi.mock('../work/tryloHostAdapter', () => ({ createTryloHostAdapter: () => ({ openFile }) }))
vi.mock('../../monaco-init', () => ({}))
vi.mock('../preview/CodePreview', () => ({
  CodePreview: ({ content }: { content: string }) => <pre>{content}</pre>,
}))
// The workbench reads recorded artifacts through this boundary; a fixture
// workspace replaces the native binary reader without touching the panel.
vi.mock('../../host-adapter/preview/resources', () => ({
  readPreviewBinary: async (filePath: string, allowedRoot?: string) => {
    const root = String(allowedRoot ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
    const path = filePath.replace(/\\/g, '/')
    const relative = root !== '' && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path
    const value = assets.files.get(relative)
    if (value === undefined) throw new Error(`missing ${relative}`)
    return value
  },
  readPreviewText: async () => '',
}))
// The three.js viewer needs WebGL; its own package proves rendering. Here only
// the frame the shared clock produced matters.
vi.mock('../embodiment/UniversalSceneViewer', () => ({
  UniversalSceneViewer: (props: { scene: { worldId: string }; frameIndex: number }) => (
    <div data-testid="scene-view" data-world={props.scene.worldId} data-frame={String(props.frameIndex)} />
  ),
}))

class ResizeFixture {
  observe(): void {}
  disconnect(): void {}
}

beforeAll(async () => {
  await import('../embodiment/EmbodimentStudioPanel')
})

beforeEach(() => {
  const fixture = buildFixture()
  assets.files = fixture.files
  vi.stubGlobal('ResizeObserver', ResizeFixture)
  // jsdom ships no SubtleCrypto; the workbench recomputes receipt digests with it.
  vi.stubGlobal('crypto', webcrypto)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

const noop = () => {}
const pkg = {
  id: 'physical-design', displayName: '机械臂设计与验证', version: '0.2.0',
  serverName: 'trylo-body', builtIn: true, available: true, state: 'installed', adoption: 'trial',
  expectedTools: ['simulate_body'], checkedAt: 0, autoUpdate: false,
  protocol: 'not-checked', detail: '', reportedVersion: null, versionMatches: null,
} as const
const platform: ToolPlatformState = {
  serviceHealth: 'ready', packages: [pkg], byId: { [pkg.id]: pkg }, loading: false,
  actions: {}, transportError: null, refresh: vi.fn(), install: vi.fn(), installBrowser: vi.fn(), uninstall: vi.fn(),
}

const WORKSPACE = 'D:/task'
const PREVIEW_ID = 'nwp13-arm'
const MANIFEST_PATH = `.trylo/out/embodiment/previews/${PREVIEW_ID}.json`
const RUN_RECEIPT = '.trylo/out/embodiment/runs/run-a/receipt.json'
const encoder = new TextEncoder()

function bytes(value: unknown): Uint8Array {
  return encoder.encode(typeof value === 'string' ? value : JSON.stringify(value, null, 2))
}

function sha256(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

function badge(verdict: 'pass' | 'fail' | 'unknown') {
  return {
    hasSimulatedEvidence: true,
    hasCustomArtifacts: false,
    verdict,
    receiptPaths: [RUN_RECEIPT],
  }
}

const SCENE = {
  schema: 'trylo-embodiment-scene/1',
  worldId: 'world-run-a',
  mjcfSha256: 'a'.repeat(64),
  units: { length: 'm', angle: 'rad', force: 'N', torque: 'Nm', time: 's' },
  world: { gravity: [0, 0, -9.81], timestepS: 0.002, boundsMeters: { min: [-2, -2, -1], max: [2, 2, 2] } },
  bodies: [
    { id: 0, name: 'world', parentId: -1, massKg: 0, isStatic: true },
    { id: 1, name: 'arm', parentId: 0, massKg: 1.2, isStatic: false },
  ],
  geoms: [{ id: 0, name: 'arm-link', bodyId: 1, type: 'box', size: [0.2, 0.05, 0.05], localPos: [0, 0, 0], localQuatWxyz: [1, 0, 0, 0], rgba: [0.2, 0.5, 0.8, 1], role: 'visual', group: 0 }],
  meshes: {}, joints: [], actuators: [], sensors: [], tendons: [], cameras: [],
}

function replay(frameCount: number, sampleHz: number, sceneSha256: string) {
  const stride = 13
  const buffer = new Float32Array(frameCount * stride)
  for (let frame = 0; frame < frameCount; frame += 1) {
    const base = frame * stride
    const t = frame / sampleHz
    buffer[base] = t
    buffer.set([0.2 + t * 0.1, 0, 0.5], base + 1)
    buffer.set([1, 0, 0, 0], base + 4)
    buffer.set([t * 0.2, 0], base + 8)
    buffer.set([0, 0], base + 10)
    buffer[base + 12] = Math.sin(t * 3)
  }
  return {
    meta: {
      schema: 'trylo-embodiment-replay/1', runId: 'run-a', sceneSha256, frameCount, sampleHz,
      dynamicBodyIds: [1],
      frameLayout: [
        { field: 'time', count: 1 }, { field: 'dynamicBodyPos', count: 3 }, { field: 'dynamicBodyQuatWxyz', count: 4 },
        { field: 'qpos', count: 2 }, { field: 'qvel', count: 2 }, { field: 'sensorData', count: 1 },
      ],
      frameStrideBytes: stride * 4,
      channelLayout: [{ channel: 'angle', field: 'sensorData', offset: 0, dim: 1, unit: 'rad' }],
      sparseEvents: [], contactFrames: [],
    },
    bin: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength),
  }
}

function buildFixture() {
  const frameCount = 12
  const sampleHz = 20
  const sceneBytes = bytes(SCENE)
  const recorded = replay(frameCount, sampleHz, sha256(sceneBytes))
  const metaBytes = bytes(recorded.meta)
  const run = `.trylo/out/embodiment/runs/run-a`
  const manifest = {
    schema: 'trylo-embodiment-preview/1',
    previewId: PREVIEW_ID,
    title: '两杆搬运具身验证',
    subtitle: 'NWP-13 fixture · 12 帧',
    domainTag: '结构搬运',
    layout: 'single',
    primaryViewId: 'view-3d',
    views: [{ kind: 'universal-3d', id: 'view-3d', title: '通用三维', runId: 'run-a', camera: { mode: 'named', name: 'front' }, overlays: ['contacts'], trailTargets: ['arm'] }],
    bookmarks: [{ label: '接触临界', tS: 0.4, severity: 'warn' }],
    truthBadge: badge('pass'),
  }
  const receipt = {
    schema: 'trylo-embodiment-receipt/1', runId: 'run-a', truthLevel: 'simulated',
    engine: { name: 'mujoco', version: '3.3.7' },
    digests: {
      mjcfSha256: 'a'.repeat(64), controllerSha256: 'b'.repeat(64),
      sceneSha256: sha256(sceneBytes), replayMetaSha256: sha256(metaBytes), replayBinSha256: sha256(recorded.bin),
    },
    artifacts: [
      { name: 'scene', path: `${run}/scene.v1.json`, sha256: sha256(sceneBytes), bytes: sceneBytes.length },
      { name: 'replayMeta', path: `${run}/replay.v1.json`, sha256: sha256(metaBytes), bytes: metaBytes.length },
      { name: 'replayBin', path: `${run}/replay.v1.bin`, sha256: sha256(recorded.bin), bytes: recorded.bin.length },
      { name: 'mjcf', path: `${run}/model.xml`, sha256: 'a'.repeat(64), bytes: 120 },
      { name: 'controller', path: `${run}/controller.json`, sha256: 'b'.repeat(64), bytes: 60 },
    ],
    contentId: 'c'.repeat(64), receiptSha256: 'd'.repeat(64),
    execution: { status: 'completed', stepsExecuted: frameCount * 10, simTimeS: (frameCount - 1) / sampleHz, physicsWarnings: [], diverged: false },
    evaluation: { verdict: 'pass' },
  }
  const publishReceipt = {
    schema: 'trylo-embodiment-preview-receipt/1', previewId: PREVIEW_ID, path: MANIFEST_PATH,
    title: manifest.title, layout: 'single', primaryViewId: 'view-3d', viewKinds: ['universal-3d'],
    runIds: ['run-a'], truthBadge: badge('pass'), iterations: 1, previewSha256: 'e'.repeat(64),
  }
  const files = new Map<string, Uint8Array>([
    [`${run}/scene.v1.json`, sceneBytes],
    [`${run}/replay.v1.json`, metaBytes],
    [`${run}/replay.v1.bin`, recorded.bin],
    [`${run}/receipt.json`, bytes(receipt)],
    [MANIFEST_PATH, bytes(manifest)],
  ])
  const publishRow: ToolMessage = {
    kind: 'tool', role: 'assistant', id: 'publish-row', createdAt: 1, status: 'done',
    summary: '已发布仿真预览',
    tool: 'mcp__trylo-embodiment__embodiment_publish_preview',
    input: { manifest, write: true },
    outputText: JSON.stringify(publishReceipt),
  }
  return { files, manifest, publishRow }
}

interface SentFrame {
  id: string
  method: string
  params: { requestId?: string; projectRoot?: string; runId?: string }
}

// The local Service Host stand-in keeps the real correlation, lifetime and
// cancellation paths; no native process starts and no worker runs.
function transport() {
  const listeners = new Set<(value: { payload: string }) => void>()
  const sent: SentFrame[] = []

  native.listen.mockImplementation(async (event: string, cb: (value: { payload: string }) => void) => {
    expect(event).toBe('servicehost://frame')
    listeners.add(cb)
    return () => listeners.delete(cb)
  })
  native.invoke.mockImplementation(async (name: string, args?: { frame?: string }) => {
    if (name !== 'servicehost_send' || !args?.frame) return undefined
    sent.push(JSON.parse(args.frame) as SentFrame)
  })

  function receive(message: object) {
    for (const listener of listeners) listener({ payload: JSON.stringify({ version: 1, ...message }) })
  }

  return {
    sent,
    reruns: () => sent.filter(frame => frame.method === 'tooling.embodimentRerun'),
    cancels: () => sent.filter(frame => frame.method === 'tooling.embodimentCancelRerun'),
    reply: (id: string, result: unknown) => receive({ type: 'response', id, ok: true, result }),
    event: (requestId: string, payload: Record<string, unknown>) =>
      receive({ type: 'event', topic: 'tooling.embodimentRerun', payload: { requestId, ...payload } }),
  }
}

type ShellProps = Pick<AppShellProps, 'topMode' | 'activeSessionId' | 'peekFile' | 'approvalDiff'> & { children?: ReactNode }

function Shell({ children, ...props }: ShellProps) {
  const [railOpen, setRailOpen] = useState(!!props.peekFile)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settings] = useState(() => ({ ...loadSettings(), workBrowserDebug: false }))
  return (
    <AppShell
      {...props}
      workspaces={[{ id: 'project', name: 'Project', root: WORKSPACE }]}
      currentWorkspaceId="project" sessions={[]} runningSessionIds={new Set()}
      leftRailCollapsed={false} onToggleLeftRail={noop} onSwitchWorkspace={noop}
      onOpenFolder={noop} onCloseWorkspace={noop} onSelectSession={noop} onNewSession={noop}
      onDeleteSession={noop} onRenameSession={noop} onArchiveSession={noop} onUnarchiveSession={noop}
      fileTreeRoot={null} previewRoot={WORKSPACE} onClosePeek={noop}
      rightRailOpen={railOpen} onToggleRightRail={() => setRailOpen(value => !value)}
      leftWidth={304} rightWidth={480} onLeftWidthChange={noop} onRightWidthChange={noop}
      settings={settings} settingsOpen={settingsOpen} onSettingsOpenChange={setSettingsOpen}
      onSettingsSave={noop} remotePairingOpen={false} onRemotePairingOpenChange={noop}
      toolPlatform={platform}
    >
      {children ?? <div>Conversation</div>}
    </AppShell>
  )
}

async function launch(button: HTMLElement) {
  await act(async () => {
    fireEvent.click(button)
    await vi.dynamicImportSettled()
  })
}

function panelRoot(): HTMLElement {
  const panel = document.querySelector<HTMLElement>('.embodiment-studio')
  if (panel === null) throw new Error('workbench is not mounted')
  return panel
}

async function openPreview() {
  const card = screen.getByRole('region', { name: '仿真预览结果' })
  const button = within(card).getByRole('button', { name: '打开仿真预览' })
  button.focus()
  await launch(button)
  await waitFor(() => expect(document.querySelector('.embodiment-studio')).not.toBeNull())
  const panel = panelRoot()
  await waitFor(() => expect(within(panel).getByText('历史产物 · 只读')).toBeVisible())
  expect(screen.getByRole('tabpanel', { name: '预览' })).toContainElement(panel)
  expect(screen.queryByRole('dialog')).toBeNull()
  return { panel, button, card }
}

async function startRerun(io: ReturnType<typeof transport>, panel: HTMLElement) {
  const button = within(panel).getByRole('button', { name: '按原世界与控制器重跑复验' })
  await waitFor(() => expect(button).toBeEnabled())
  await act(async () => {
    fireEvent.click(button)
    await Promise.resolve()
  })
  await waitFor(() => expect(io.reruns()).toHaveLength(1))
  const request = io.reruns()[0]!
  expect(request.params).toMatchObject({ projectRoot: WORKSPACE, runId: 'run-a' })
  io.reply(request.id, { ok: true, requestId: 'rerun-1', sourceRunId: 'run-a', durationS: 0.9 })
  await waitFor(() => expect(within(panel).getByText('正在重跑 run-a…')).toBeVisible())
  return request
}

describe.each(['code', 'work'] as const)('%s embodiment preview in AppShell', mode => {
  const identity = { topMode: mode, activeSessionId: mode + '-one' }

  it('opens recorded history from the result card without recomputing, and restores focus on close', async () => {
    const io = transport()
    const { publishRow } = buildFixture()
    const row = withEmbodimentResults([publishRow], <div key="raw">原始工具行</div>)
    render(<Shell {...identity}>{row}</Shell>)

    const card = screen.getByRole('region', { name: '仿真预览结果' })
    expect(card).toHaveTextContent('两杆搬运具身验证')
    expect(card).toHaveTextContent('物理实测')
    expect(card).toHaveTextContent('判定 · 通过')
    expect(card).toHaveTextContent('1 轮迭代')
    expect(screen.getByText('原始工具行')).toBeVisible()
    expect(io.sent).toHaveLength(0)

    const { panel, button } = await openPreview()
    expect(within(panel).getByText('两杆搬运具身验证')).toBeVisible()
    await waitFor(() => expect(within(panel).getByText('物理实测通过')).toBeVisible())
    expect(within(panel).getByTestId('scene-view')).toHaveAttribute('data-world', 'world-run-a')
    // A recorded preview is read-only: opening must not step the engine again.
    expect(io.sent.filter(frame => frame.method === 'tooling.embodimentRerun')).toHaveLength(0)

    const close = screen.getByRole('button', { name: '收起面板' })
    close.focus()
    fireEvent.click(close)
    await waitFor(() => expect(document.querySelector('.embodiment-studio')).toBeNull())
    expect(document.activeElement).toBe(button)
  })

  it('returns to the file preview underneath the inspection', async () => {
    const path = mode === 'code' ? 'D:/task/arm.ts' : 'D:/task/arm.md'
    const content = mode === 'code' ? 'export const lengthMm = 160' : '上臂长度 160 mm'
    const { publishRow } = buildFixture()
    const row = withEmbodimentResults([publishRow], <div key="raw">原始工具行</div>)
    render(<Shell {...identity} peekFile={{ path, content, requestId: 1 }}>{row}</Shell>)

    const file = await screen.findByText(content)
    await openPreview()
    expect(file).not.toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: '返回上个预览' }))
    await waitFor(() => expect(document.querySelector('.embodiment-studio')).toBeNull())
    expect(file).toBeVisible()
    expect(screen.getByRole('tab', { name: '预览' })).toHaveFocus()
  })

  it('cancels an in-flight recompute when the conversation changes', async () => {
    const io = transport()
    const { publishRow } = buildFixture()
    const row = withEmbodimentResults([publishRow], <div key="raw">原始工具行</div>)
    const view = render(<Shell {...identity}>{row}</Shell>)

    const { panel } = await openPreview()
    await startRerun(io, panel)

    view.rerender(<Shell {...identity} activeSessionId={mode + '-two'}>{row}</Shell>)
    await waitFor(() => expect(io.cancels()).toHaveLength(1))
    expect(io.cancels()[0]!.params).toEqual({ requestId: 'rerun-1' })
    expect(document.querySelector('.embodiment-studio')).toBeNull()
    expect(io.reruns()).toHaveLength(1)
  })

  it('cancels an in-flight recompute when the mode changes', async () => {
    const io = transport()
    const { publishRow } = buildFixture()
    const row = withEmbodimentResults([publishRow], <div key="raw">原始工具行</div>)
    const view = render(<Shell {...identity}>{row}</Shell>)

    const { panel } = await openPreview()
    await startRerun(io, panel)

    view.rerender(<Shell topMode={mode === 'code' ? 'work' : 'code'} activeSessionId={mode + '-one'}>{row}</Shell>)
    await waitFor(() => expect(io.cancels()).toHaveLength(1))
    expect(io.cancels()[0]!.params).toEqual({ requestId: 'rerun-1' })
  })

  it('stops the running job when an approval diff takes the rail', async () => {
    const io = transport()
    const { publishRow } = buildFixture()
    const row = withEmbodimentResults([publishRow], <div key="raw">原始工具行</div>)
    const view = render(<Shell {...identity}>{row}</Shell>)

    const { panel } = await openPreview()
    await startRerun(io, panel)

    view.rerender(
      <Shell {...identity} approvalDiff={{ path: `${WORKSPACE}/arm.ts`, source: mode, onClose: noop }}>
        {row}
      </Shell>,
    )
    await waitFor(() => expect(io.cancels()).toHaveLength(1))
    expect(document.querySelector('.embodiment-studio')).toBeNull()
  })

  it('reports the host outcome of a completed recompute without replacing history', async () => {
    const io = transport()
    const { publishRow } = buildFixture()
    const row = withEmbodimentResults([publishRow], <div key="raw">原始工具行</div>)
    render(<Shell {...identity}>{row}</Shell>)

    const { panel } = await openPreview()
    await startRerun(io, panel)

    io.event('rerun-1', { runId: 'run-a2', status: 'completed', reproduced: true, contentIdMatch: true })
    await waitFor(() => expect(within(panel).getByText(/本次重跑：复现一致/)).toBeVisible())
    expect(within(panel).getByText('（不替换历史回执）')).toBeVisible()
    expect(within(panel).getByText('历史产物 · 只读')).toBeVisible()
    expect(io.reruns()).toHaveLength(1)
  })
})
