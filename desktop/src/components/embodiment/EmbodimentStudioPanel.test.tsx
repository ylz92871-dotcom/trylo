/**
 * NWP-12 acceptance for the adaptive workbench and its single session owner.
 *
 * Real production components render here except for three heavy bridges:
 * UniversalSceneViewer, ModelPreview and InteractiveWebPreview are replaced by
 * prop-recording doubles at their module boundary. Their own packages already
 * test rendering, files and iframes; this suite proves the panel passes the
 * correct scene, clock, path and allowedRoot. A real Chromium probe covers the
 * composed panel with the real viewers.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { parsePresentationManifest } from './manifest'
import { EmbodimentStudioPanel } from './EmbodimentStudioPanel'
import {
  type EmbodimentArtifactIo,
  type EmbodimentRerunOutcome,
  type EmbodimentRerunPort,
} from './use-embodiment-session'
import type { EmbodimentSeed, PresentationManifestV1, ViewModule } from './types'

vi.mock('./UniversalSceneViewer', () => ({
  UniversalSceneViewer: (props: {
    scene: { worldId: string }
    replay: { meta: { runId: string } } | null
    compareReplay?: { meta: { runId: string } } | null
    frameIndex: number
    overlays?: string[]
    camera?: { mode: string; name?: string }
  }) => (
    <div
      data-testid="scene-view"
      data-world={props.scene.worldId}
      data-frame={String(props.frameIndex)}
      data-compare={props.compareReplay?.meta.runId ?? ''}
      data-overlays={(props.overlays ?? []).join(',')}
      data-camera={`${props.camera?.mode ?? ''}:${props.camera?.name ?? ''}`}
    />
  ),
}))

vi.mock('../preview/ModelPreview', () => ({
  ModelPreview: (props: { path: string; allowedRoot?: string }) => (
    <div data-testid="model-view" data-path={props.path} data-root={props.allowedRoot} />
  ),
}))

vi.mock('../preview/InteractiveWebPreview', () => ({
  InteractiveWebPreview: (props: { path: string; allowedRoot?: string; onStatic: () => void }) => (
    <div data-testid="web-view" data-path={props.path} data-root={props.allowedRoot}>
      <button type="button" onClick={props.onStatic}>
        静态回退
      </button>
    </div>
  ),
}))

vi.mock('../../host-adapter/preview/resources', () => ({
  readPreviewBinary: async () => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]),
  readPreviewText: async () => '',
}))

const WORKSPACE = 'D:/trylo-probe/workspace'
const MANIFEST_PATH = '.trylo/out/embodiment/embodiment-preview.v1.json'
const encoder = new TextEncoder()

function bytes(value: unknown): Uint8Array {
  return encoder.encode(typeof value === 'string' ? value : JSON.stringify(value, null, 2))
}

function sha256(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

interface RunFixture {
  readonly runId: string
  readonly files: Record<string, Uint8Array>
  readonly frameCount: number
  readonly sampleHz: number
}

function buildReplay(
  runId: string,
  frameCount: number,
  sampleHz: number,
  sceneSha256: string,
): {
  meta: Record<string, unknown>
  bin: Uint8Array
} {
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
      schema: 'trylo-embodiment-replay/1',
      runId,
      sceneSha256,
      frameCount,
      sampleHz,
      dynamicBodyIds: [1],
      frameLayout: [
        { field: 'time', count: 1 },
        { field: 'dynamicBodyPos', count: 3 },
        { field: 'dynamicBodyQuatWxyz', count: 4 },
        { field: 'qpos', count: 2 },
        { field: 'qvel', count: 2 },
        { field: 'sensorData', count: 1 },
      ],
      frameStrideBytes: stride * 4,
      channelLayout: [{ channel: 'angle', field: 'sensorData', offset: 0, dim: 1, unit: 'rad' }],
      sparseEvents: [
        {
          frame: Math.floor(frameCount / 2),
          tS: Math.floor(frameCount / 2) / sampleHz,
          kind: 'contact',
          label: '接触临界',
          severity: 'warn',
        },
      ],
      contactFrames: [],
    },
    bin: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength),
  }
}

function buildRun(
  runId: string,
  frameCount: number,
  sampleHz: number,
  verdict: 'pass' | 'fail' | 'unknown',
): RunFixture {
  const scene = {
    schema: 'trylo-embodiment-scene/1',
    worldId: `world-${runId}`,
    mjcfSha256: 'a'.repeat(64),
    units: { length: 'm', angle: 'rad', force: 'N', torque: 'Nm', time: 's' },
    world: {
      gravity: [0, 0, -9.81],
      timestepS: 0.002,
      boundsMeters: { min: [-2, -2, -1], max: [2, 2, 2] },
    },
    bodies: [
      { id: 0, name: 'world', parentId: -1, massKg: 0, isStatic: true },
      { id: 1, name: 'arm', parentId: 0, massKg: 1.2, isStatic: false },
    ],
    geoms: [
      {
        id: 0,
        name: 'arm-link',
        bodyId: 1,
        type: 'box',
        size: [0.2, 0.05, 0.05],
        localPos: [0, 0, 0],
        localQuatWxyz: [1, 0, 0, 0],
        rgba: [0.2, 0.5, 0.8, 1],
        role: 'visual',
        group: 0,
      },
    ],
    meshes: {},
    joints: [],
    actuators: [],
    sensors: [],
    tendons: [],
    cameras: [],
  }
  const sceneBytes = bytes(scene)
  const replay = buildReplay(runId, frameCount, sampleHz, sha256(sceneBytes))
  const metaBytes = bytes(replay.meta)
  const bin = replay.bin
  const prefix = `.trylo/out/embodiment/runs/${runId}`
  const receipt = {
    schema: 'trylo-embodiment-receipt/1',
    runId,
    truthLevel: 'simulated',
    engine: { name: 'mujoco', version: '3.3.7' },
    digests: {
      mjcfSha256: 'a'.repeat(64),
      controllerSha256: 'b'.repeat(64),
      sceneSha256: sha256(sceneBytes),
      replayMetaSha256: sha256(metaBytes),
      replayBinSha256: sha256(bin),
    },
    artifacts: [
      {
        name: 'scene',
        path: `${prefix}/scene.v1.json`,
        sha256: sha256(sceneBytes),
        bytes: sceneBytes.length,
      },
      {
        name: 'replayMeta',
        path: `${prefix}/replay.v1.json`,
        sha256: sha256(metaBytes),
        bytes: metaBytes.length,
      },
      {
        name: 'replayBin',
        path: `${prefix}/replay.v1.bin`,
        sha256: sha256(bin),
        bytes: bin.length,
      },
      { name: 'mjcf', path: `${prefix}/model.xml`, sha256: 'a'.repeat(64), bytes: 120 },
      { name: 'controller', path: `${prefix}/controller.json`, sha256: 'b'.repeat(64), bytes: 60 },
    ],
    contentId: 'c'.repeat(64),
    receiptSha256: 'd'.repeat(64),
    execution: {
      status: 'completed',
      stepsExecuted: frameCount * 10,
      simTimeS: (frameCount - 1) / sampleHz,
      physicsWarnings: [],
      diverged: false,
    },
    evaluation: { verdict },
  }
  return {
    runId,
    frameCount,
    sampleHz,
    files: {
      [`${prefix}/scene.v1.json`]: sceneBytes,
      [`${prefix}/replay.v1.json`]: metaBytes,
      [`${prefix}/replay.v1.bin`]: bin,
      [`${prefix}/receipt.json`]: bytes(receipt),
    },
  }
}

function manifestFor(
  layout: PresentationManifestV1['layout'],
  runs: RunFixture[],
): PresentationManifestV1 {
  const views: ViewModule[] = [
    {
      kind: 'universal-3d',
      id: 'view-3d',
      title: '通用三维',
      runId: runs[0]?.runId ?? '',
      compareRunId: runs[1]?.runId,
      camera: { mode: 'named', name: 'front' },
      overlays: ['contacts', 'axes'],
      trailTargets: ['arm'],
    },
    {
      kind: 'rendered-media',
      id: 'view-media',
      title: '关键帧',
      runId: runs[0]?.runId ?? '',
      mediaKind: 'image-grid',
      items: [
        {
          path: `.trylo/out/embodiment/runs/${runs[0]?.runId}/media/frame-01.png`,
          label: '起始',
          tStartS: 0,
        },
        {
          path: `.trylo/out/embodiment/runs/${runs[0]?.runId}/media/frame-02.png`,
          label: '中段',
          tStartS: 0.4,
        },
      ],
    },
    {
      kind: 'telemetry-lab',
      id: 'view-telemetry',
      title: '关节遥测',
      runId: runs[0]?.runId ?? '',
      compareRunId: runs[1]?.runId,
      charts: [
        {
          id: 'chart-angle',
          title: '关节角',
          type: 'timeseries',
          series: [{ channel: 'angle', label: '角度', unit: 'rad' }],
          zeroLine: true,
        },
      ],
    },
    {
      kind: 'iteration-diff',
      id: 'view-iteration',
      title: '迭代谱系',
      runIds: runs.map((run) => run.runId),
      summaryRows: runs.map((run, index) => ({
        runId: run.runId,
        hypothesis: `假设 ${index + 1}`,
        change: `改动 ${index + 1}`,
        verdict: index === 0 ? 'pass' : 'fail',
        keyMetric: `${0.42 + index} rad`,
      })),
    },
    {
      kind: 'cad-model',
      id: 'view-cad',
      title: 'CAD 总装',
      path: '.trylo/out/embodiment/assets/arm.stl',
    },
    {
      kind: 'custom-web',
      id: 'view-web',
      title: '工程页面',
      entryHtmlPath: '.trylo/out/embodiment/assets/lab.html',
      boundRunIds: [runs[0]?.runId ?? ''],
    },
  ]
  const receiptPaths = runs.map((run) => `.trylo/out/embodiment/runs/${run.runId}/receipt.json`)
  return parsePresentationManifest({
    schema: 'trylo-embodiment-preview/1',
    previewId: 'nwp12-fixture',
    title: '机械臂落地验证',
    subtitle: 'NWP-12 fixture · 40 帧',
    domainTag: '机械臂',
    primaryRunId: runs[0]?.runId,
    layout,
    primaryViewId: 'view-3d',
    views,
    bookmarks: [
      { label: '接触临界', tS: 0.4, severity: 'warn', note: '接触力接近阈值' },
      { label: '目标到达', tS: 0.72, severity: 'pass' },
    ],
    truthBadge: {
      hasSimulatedEvidence: true,
      hasCustomArtifacts: true,
      verdict: 'pass',
      receiptPaths,
    },
  })
}

interface Fixture {
  readonly seed: EmbodimentSeed
  readonly io: EmbodimentArtifactIo
  readonly files: Record<string, Uint8Array>
  readonly runs: RunFixture[]
}

function buildFixture(
  layout: PresentationManifestV1['layout'],
  options: { verdict?: 'pass' | 'fail'; digestUnavailable?: boolean; mutateRun?: string } = {},
): Fixture {
  const runs = [
    buildRun('run-a', 40, 50, options.verdict ?? 'pass'),
    buildRun('run-b', 30, 25, options.verdict ?? 'pass'),
  ]
  const manifest = manifestFor(layout, runs)
  const files: Record<string, Uint8Array> = { ...(runs[0]?.files ?? {}), ...(runs[1]?.files ?? {}) }
  files[MANIFEST_PATH] = bytes(manifest)
  if (options.mutateRun !== undefined) {
    const path = `.trylo/out/embodiment/runs/${options.mutateRun}/scene.v1.json`
    const original = files[path]
    if (original !== undefined) files[path] = new Uint8Array([...original, 32])
  }
  const seed: EmbodimentSeed = {
    schema: 'trylo-embodiment-seed/1',
    previewId: manifest.previewId,
    workspaceRoot: WORKSPACE,
    manifestPath: MANIFEST_PATH,
    manifest,
  }
  const io: EmbodimentArtifactIo = {
    async read(filePath, allowedRoot) {
      const root = allowedRoot.replace(/\\/g, '/').replace(/\/+$/, '')
      if (!filePath.startsWith(`${root}/`)) throw new Error('outside workspace')
      const relative = filePath.slice(root.length + 1)
      const value = files[relative]
      if (value === undefined) throw new Error(`missing ${relative}`)
      return value
    },
    async digest(value) {
      if (options.digestUnavailable === true) throw new Error('WebCrypto unavailable')
      return sha256(value)
    },
  }
  return { seed, io, files, runs }
}

function renderPanel(
  fixture: Fixture,
  extra: { rerunPort?: EmbodimentRerunPort | null; now?: () => number } = {},
) {
  return render(
    <EmbodimentStudioPanel
      seed={fixture.seed}
      artifactIo={fixture.io}
      rerunPort={extra.rerunPort}
      now={extra.now}
    />,
  )
}

beforeAll(() => {
  configure({ asyncUtilTimeout: 4000 })
  class ResizeFixture {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  vi.stubGlobal('ResizeObserver', ResizeFixture)
  if (typeof URL.createObjectURL !== 'function') {
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:nwp12' })
  }
  if (typeof URL.revokeObjectURL !== 'function') {
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined })
  }
})

beforeEach(() => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:nwp12')
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function waitForScene(): Promise<HTMLElement> {
  return screen.findByTestId('scene-view')
}

describe('truth badge and evidence', () => {
  it('shows pass only after the loaded receipt digests match', async () => {
    renderPanel(buildFixture('tabs'))
    await waitForScene()
    expect(screen.getByTestId('scene-view')).toHaveAttribute('data-camera', 'auto:')
    await waitFor(() => expect(screen.getByText('物理实测通过')).toBeInTheDocument())
    expect(screen.getByText('自定义交互视图（非物理引擎实测）')).toBeInTheDocument()
    const evidence = screen.getByText(/回执核验 2\/2/).closest('details')
    expect(evidence).not.toBeNull()
    expect(within(evidence as HTMLElement).getAllByText('摘要一致')).toHaveLength(2)
  })

  it('downgrades a mismatched artifact to 无法判定', async () => {
    renderPanel(buildFixture('tabs', { mutateRun: 'run-a' }))
    await waitForScene()
    await waitFor(() => expect(screen.getByText('无法判定')).toBeInTheDocument())
    expect(screen.getByText('回执摘要不一致')).toBeInTheDocument()
    expect(screen.queryByText('物理实测通过')).not.toBeInTheDocument()
  })

  it('reports an unavailable digest as 无法判定 instead of trusting the seed verdict', async () => {
    renderPanel(buildFixture('tabs', { digestUnavailable: true }))
    await waitForScene()
    await waitFor(() => expect(screen.getByText('无法判定')).toBeInTheDocument())
    expect(screen.getAllByText('回执校验不可用').length).toBeGreaterThan(0)
  })
})

describe('four manifest layouts', () => {
  it('tabs exposes a roving tablist and mounts only the selected viewer', async () => {
    const fixture = buildFixture('tabs')
    renderPanel(fixture)
    expect(screen.getByRole('tablist')).toBeInTheDocument()
    await waitForScene()
    fireEvent.click(screen.getByRole('tab', { name: /关节遥测/ }))
    expect(await screen.findByLabelText('关节遥测 遥测实验台')).toBeInTheDocument()
    expect(screen.queryByTestId('scene-view')).not.toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /关节遥测/ })).toHaveAttribute('aria-selected', 'true')
  })

  it('single uses a compact switcher and keeps one stage mounted', async () => {
    renderPanel(buildFixture('single'))
    expect(screen.getByRole('group', { name: '切换视图' })).toBeInTheDocument()
    await waitForScene()
    fireEvent.click(screen.getByRole('button', { name: '关键帧' }))
    expect(await screen.findByLabelText('关键帧（引擎渲染媒体）')).toBeInTheDocument()
    expect(screen.queryByTestId('scene-view')).not.toBeInTheDocument()
  })

  it('split-compare mounts two panes and lets the operator choose the secondary view', async () => {
    renderPanel(buildFixture('split-compare'))
    expect(document.querySelector('.embodiment-studio__split')).not.toBeNull()
    await waitForScene()
    expect(await screen.findByLabelText('关节遥测 遥测实验台')).toBeInTheDocument()
    const select = screen.getByLabelText('对比副视图')
    fireEvent.change(select, { target: { value: 'view-media' } })
    expect(await screen.findByLabelText('关键帧（引擎渲染媒体）')).toBeInTheDocument()
    expect(screen.queryByLabelText('关节遥测 遥测实验台')).not.toBeInTheDocument()
  })

  it('stage-plus-inspector opens a secondary view and can promote it to the stage', async () => {
    renderPanel(buildFixture('stage-plus-inspector'))
    expect(screen.getByRole('complementary', { name: '其余视图' })).toBeInTheDocument()
    await waitForScene()
    const inspector = screen.getByRole('complementary', { name: '其余视图' })
    const telemetrySummary = within(inspector).getByText('关节遥测').closest('summary')
    expect(telemetrySummary).not.toBeNull()
    fireEvent.click(telemetrySummary as HTMLElement)
    expect(await within(inspector).findByLabelText('关节遥测 遥测实验台')).toBeInTheDocument()
    const section = (telemetrySummary as HTMLElement).closest(
      '.embodiment-studio__inspector-section',
    )
    expect(section).not.toBeNull()
    fireEvent.click(within(section as HTMLElement).getByRole('button', { name: '设为舞台' }))
    expect(await screen.findByLabelText('关节遥测 遥测实验台')).toBeInTheDocument()
  })
})

describe('six modalities and bridge wiring', () => {
  it('renders the rendered-media grid from the real viewer', async () => {
    renderPanel(buildFixture('tabs'))
    await waitForScene()
    fireEvent.click(screen.getByRole('tab', { name: /关键帧/ }))
    const media = await screen.findByLabelText('关键帧（引擎渲染媒体）')
    await waitFor(() =>
      expect(within(media).getAllByRole('listitem').length).toBeGreaterThanOrEqual(2),
    )
  })

  it('renders the iteration lineage with recorded events', async () => {
    renderPanel(buildFixture('tabs'))
    await waitForScene()
    fireEvent.click(screen.getByRole('tab', { name: /迭代谱系/ }))
    expect(await screen.findByLabelText('迭代谱系 迭代谱系')).toBeInTheDocument()
    expect(screen.getByText('假设 1')).toBeInTheDocument()
  })

  it('passes the CAD artifact path under the workspace root to ModelPreview', async () => {
    renderPanel(buildFixture('tabs'))
    await waitForScene()
    fireEvent.click(screen.getByRole('tab', { name: /CAD 总装/ }))
    const model = await screen.findByTestId('model-view')
    expect(model.getAttribute('data-path')).toBe(
      `${WORKSPACE}/.trylo/out/embodiment/assets/arm.stl`,
    )
    expect(model.getAttribute('data-root')).toBe(WORKSPACE)
  })

  it('passes the custom page path and keeps the custom truth label visible', async () => {
    renderPanel(buildFixture('tabs'))
    await waitForScene()
    fireEvent.click(screen.getByRole('tab', { name: /工程页面/ }))
    const web = await screen.findByTestId('web-view')
    expect(web.getAttribute('data-path')).toBe(`${WORKSPACE}/.trylo/out/embodiment/assets/lab.html`)
    expect(web.getAttribute('data-root')).toBe(WORKSPACE)
    expect(screen.getAllByText('自定义交互视图（非物理引擎实测）').length).toBeGreaterThan(0)
  })
})

describe('one clock across modalities', () => {
  it('a bookmark moves the 3D frame and the telemetry readout to the same frame', async () => {
    renderPanel(buildFixture('split-compare'))
    await waitForScene()
    const telemetry = await screen.findByLabelText('关节遥测 遥测实验台')
    const footer = screen.getByLabelText('统一时钟与重跑')
    fireEvent.click(within(footer).getByRole('button', { name: /接触临界/ }))
    const frame = Number(screen.getByTestId('scene-view').getAttribute('data-frame'))
    expect(frame).toBeGreaterThan(0)
    expect(within(telemetry).getByText(new RegExp(`帧 ${frame} / 39`))).toBeInTheDocument()
    expect(within(footer).getByText(new RegExp(`${frame + 1}/40`))).toBeInTheDocument()
  })

  it('plays both mounted views from one interval and maps time into each run rate', async () => {
    let clock = 1000
    const fixture = buildFixture('split-compare')
    renderPanel(fixture, { now: () => clock })
    await waitForScene()
    const telemetry = await screen.findByLabelText('关节遥测 遥测实验台')
    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: '播放统一时钟' }))
    clock += 400
    act(() => {
      vi.advanceTimersByTime(40)
    })
    expect(screen.getByTestId('scene-view')).toHaveAttribute('data-frame', '20')
    expect(within(telemetry).getByText(/帧 20 \/ 39/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '暂停统一时钟' }))
    expect(screen.getByTestId('scene-view')).toHaveAttribute('data-frame', '20')
  })
})

describe('rerun and cancel', () => {
  function deferredPort(): {
    port: EmbodimentRerunPort
    resolve: (outcome: EmbodimentRerunOutcome) => void
    signal: () => AbortSignal | null
    cancel: ReturnType<typeof vi.fn>
  } {
    let resolver: ((outcome: EmbodimentRerunOutcome) => void) | null = null
    let captured: AbortSignal | null = null
    const cancel = vi.fn()
    const port: EmbodimentRerunPort = {
      run: (_request, signal) =>
        new Promise<EmbodimentRerunOutcome>((resolve) => {
          captured = signal
          resolver = resolve
        }),
      cancel,
    }
    return {
      port,
      resolve: (outcome) => {
        resolver?.(outcome)
      },
      signal: () => captured,
      cancel,
    }
  }

  it('marks a canceled rerun immediately, aborts the host signal and ignores a late success', async () => {
    const deferred = deferredPort()
    renderPanel(buildFixture('tabs'), { rerunPort: deferred.port })
    await waitForScene()
    const rerunButton = await screen.findByRole('button', { name: /按原世界与控制器重跑复验/ })
    await waitFor(() => expect(rerunButton).toBeEnabled())
    fireEvent.click(rerunButton)
    expect(await screen.findByText(/正在重跑 run-a/)).toBeInTheDocument()
    expect(deferred.signal()?.aborted).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: /中止/ }))
    expect(await screen.findByText('已中止本次重跑。')).toBeInTheDocument()
    expect(deferred.signal()?.aborted).toBe(true)
    expect(deferred.cancel).toHaveBeenCalledWith('run-a')
    await act(async () => {
      deferred.resolve({ status: 'completed', reproduced: true, runId: 'run-late' })
    })
    expect(screen.queryByText(/本次重跑：复现一致/)).not.toBeInTheDocument()
    expect(screen.getByText('已中止本次重跑。')).toBeInTheDocument()
  })

  it('reports a completed live rerun separately from the historical receipt', async () => {
    const deferred = deferredPort()
    renderPanel(buildFixture('tabs'), { rerunPort: deferred.port })
    await waitForScene()
    const rerunButton = await screen.findByRole('button', { name: /按原世界与控制器重跑复验/ })
    await waitFor(() => expect(rerunButton).toBeEnabled())
    fireEvent.click(rerunButton)
    expect(await screen.findByText(/正在重跑 run-a/)).toBeInTheDocument()
    await act(async () => {
      deferred.resolve({
        status: 'completed',
        reproduced: true,
        runId: 'run-live',
        frameCount: 40,
        simTimeS: 0.78,
      })
    })
    expect(await screen.findByText(/本次重跑：复现一致/)).toBeInTheDocument()
    expect(screen.getByText('历史产物 · 只读')).toBeInTheDocument()
    expect(screen.getByText(/不替换历史回执/)).toBeInTheDocument()
  })
})

describe('keyboard focus protection', () => {
  it('keeps focus on the tab when arrow keys move selection', async () => {
    renderPanel(buildFixture('tabs'))
    await waitForScene()
    const first = screen.getByRole('tab', { name: /通用三维/ })
    first.focus()
    fireEvent.keyDown(first, { key: 'ArrowRight' })
    const next = screen.getByRole('tab', { name: /关键帧/ })
    expect(next).toHaveFocus()
    expect(next).toHaveAttribute('aria-selected', 'true')
  })

  it('keeps focus on the inspector summary after collapsing and moves it to the new heading after promotion', async () => {
    renderPanel(buildFixture('stage-plus-inspector'))
    await waitForScene()
    const inspector = screen.getByRole('complementary', { name: '其余视图' })
    const summary = within(inspector).getAllByText('关节遥测')[0]?.closest('summary')
    expect(summary).not.toBeNull()
    ;(summary as HTMLElement).focus()
    expect(summary).toHaveFocus()
    fireEvent.click(summary as HTMLElement)
    expect(summary).toHaveFocus()
    fireEvent.click(summary as HTMLElement)
    expect(summary).toHaveFocus()
    const promote = within(inspector).getAllByRole('button', { name: '设为舞台' })[0]
    expect(promote).toBeDefined()
    fireEvent.click(promote as HTMLElement)
    await waitFor(() => expect(document.querySelector('[data-view-heading]')).toHaveFocus())
  })
})

describe('token stylesheet contract', () => {
  const css = readFileSync(
    resolve(process.cwd(), 'src/styles/components/embodiment-studio.css'),
    'utf8',
  )
  const indexCss = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8')

  it('uses only theme tokens, no overrides and no literal colours', () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(css).not.toMatch(/\brgba?\(/)
    expect(css).not.toMatch(/\bhsla?\(/)
    expect(css).not.toMatch(/!important/)
  })

  it('scopes the container query to the panel and covers 760/480/380 widths', () => {
    expect(css).toContain('@container embodiment-studio (max-width: 760px)')
    expect(css).toContain('@container embodiment-studio (max-width: 480px)')
    expect(css).toContain('@container embodiment-studio (max-width: 380px)')
    expect(css).toContain('container-type: inline-size')
    expect(css).toContain('prefers-reduced-motion: reduce')
    expect(indexCss).toContain("@import './styles/components/embodiment-studio.css';")
  })
})
