/**
 * NWP-15 end-to-end UI acceptance on the four real benchmark artifacts.
 *
 * Every manifest, scene, replay, receipt, media file, STL and custom page read
 * here was produced by `desktop-services/scripts/embodiment/benchmarks.py` on
 * the real MuJoCo 3.3.7 engine. Nothing is synthesized in this file.
 *
 * Heavy bridges replaced at their module boundary (their own suites cover the
 * rendering):
 * - UniversalSceneViewer (WebGL scene)
 * - RenderedMediaViewer (image/video transport)
 * - ModelPreview (CAD asset)
 * - InteractiveWebPreview (sandboxed HTML)
 * The panel, session owner, manifest parser, receipt verification, telemetry
 * charts and iteration lineage are the real production implementations.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { EmbodimentStudioPanel } from './EmbodimentStudioPanel'
import type { EmbodimentArtifactIo } from './use-embodiment-session'
import type { EmbodimentSeed, PresentationManifestV1 } from './types'

vi.mock('./UniversalSceneViewer', () => ({
  UniversalSceneViewer: (props: {
    scene: { worldId: string }
    replay: { meta: { runId: string } } | null
    compareReplay?: { meta: { runId: string } } | null
    frameIndex: number
    overlays?: string[]
    camera?: { mode: string; name?: string; followBody?: string }
    trailTargets?: string[]
  }) => (
    <div
      data-testid="scene-view"
      data-world={props.scene.worldId}
      data-run={props.replay?.meta.runId ?? ''}
      data-compare={props.compareReplay?.meta.runId ?? ''}
      data-frame={String(props.frameIndex)}
      data-overlays={(props.overlays ?? []).join(',')}
      data-camera={`${props.camera?.mode ?? ''}:${props.camera?.name ?? ''}:${props.camera?.followBody ?? ''}`}
      data-trails={(props.trailTargets ?? []).join(',')}
    />
  ),
}))

vi.mock('./RenderedMediaViewer', () => ({
  RenderedMediaViewer: (props: {
    view: { mediaKind: string; items: readonly { label: string; path: string; tStartS?: number }[] }
    currentTimeS?: number
    onSeekTime?: (timeS: number) => void
  }) => (
    <div
      data-testid="media-view"
      data-kind={props.view.mediaKind}
      data-items={String(props.view.items.length)}
      data-clock={String(props.currentTimeS ?? '')}
    >
      {props.view.items.map((item) => (
        <button
          key={item.path}
          type="button"
          aria-label={`播放 ${item.label}`}
          onClick={() => props.onSeekTime?.(item.tStartS ?? 0)}
        >
          {item.label}
        </button>
      ))}
    </div>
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

const FIXTURES = resolve(
  process.cwd(),
  '../_workspace/tasks/trylo-universal-embodiment-20261213/NWP-15/ui-fixtures.json',
)

interface FixtureEntry {
  readonly benchmark: 'carry' | 'pole' | 'quad' | 'mesh'
  readonly workspaceRoot: string
  readonly manifestPath: string
  readonly previewId: string
  readonly previewSha256: string
  readonly primaryRunId: string
  readonly truthBadge: PresentationManifestV1['truthBadge']
}

interface FixtureReport {
  readonly benchmarks: readonly FixtureEntry[]
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function makeIo(): EmbodimentArtifactIo {
  return {
    read: async (filePath, allowedRoot) => {
      const root = resolve(allowedRoot)
      const target = resolve(filePath)
      if (!target.startsWith(root)) throw new Error(`artifact outside root: ${target}`)
      if (!existsSync(target)) throw new Error(`artifact missing: ${target}`)
      // Copy into a standalone Uint8Array: Node's Buffer shares a pool and a
      // consumer that reads `.buffer` must not see neighbouring bytes.
      return new Uint8Array(readFileSync(target))
    },
    digest: async (bytes) => sha256Bytes(bytes),
  }
}

function fixture(benchmark: FixtureEntry['benchmark']): FixtureEntry {
  if (!existsSync(FIXTURES)) {
    throw new Error(
      `真实基准 fixture 缺失：${FIXTURES}。先运行 benchmarks.py --emit-ui。`,
    )
  }
  const report = JSON.parse(readFileSync(FIXTURES, 'utf8')) as FixtureReport
  const found = report.benchmarks.find((entry) => entry.benchmark === benchmark)
  if (found === undefined) throw new Error(`fixture has no benchmark ${benchmark}`)
  return found
}

function manifestOf(entry: FixtureEntry): PresentationManifestV1 {
  const path = resolve(entry.workspaceRoot, entry.manifestPath)
  return JSON.parse(readFileSync(path, 'utf8')) as PresentationManifestV1
}

function seedOf(entry: FixtureEntry): EmbodimentSeed {
  return {
    schema: 'trylo-embodiment-seed/1',
    previewId: entry.previewId,
    workspaceRoot: entry.workspaceRoot,
    manifestPath: entry.manifestPath,
    manifest: manifestOf(entry),
  }
}

function renderBenchmark(benchmark: FixtureEntry['benchmark']): FixtureEntry {
  const entry = fixture(benchmark)
  const seed = seedOf(entry)
  render(<EmbodimentStudioPanel seed={seed} artifactIo={makeIo()} now={() => 1765737600000} />)
  return entry
}

function runScene(entry: FixtureEntry, runId: string): { worldId: string } {
  const scenePath = resolve(
    entry.workspaceRoot,
    '.trylo/out/embodiment/runs',
    runId,
    'scene.v1.json',
  )
  return JSON.parse(readFileSync(scenePath, 'utf8')) as { worldId: string }
}

function clock(): HTMLElement {
  return screen.getByLabelText('统一帧游标')
}

beforeAll(() => {
  configure({ asyncUtilTimeout: 8000 })
  class ResizeFixture {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  vi.stubGlobal('ResizeObserver', ResizeFixture)
  if (typeof URL.createObjectURL !== 'function') {
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:nwp15' })
  }
  if (typeof URL.revokeObjectURL !== 'function') {
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined })
  }
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

async function scene(): Promise<HTMLElement> {
  return screen.findByTestId('scene-view')
}

describe('carry: real 1 N loss and revised model', () => {
  it('loads the real scene, ghost comparison, contact overlay and failure lineage', async () => {
    const entry = renderBenchmark('carry')
    const view = await scene()
    expect(view).toHaveAttribute('data-world', runScene(entry, 'carry-pass').worldId)
    expect(view).toHaveAttribute('data-run', 'carry-pass')
    expect(view).toHaveAttribute('data-compare', 'carry-fail')
    expect(view).toHaveAttribute('data-overlays', 'contacts,axes')
    expect(view).toHaveAttribute('data-trails', 'block')
    await waitFor(() => expect(screen.getAllByText('回执摘要一致').length).toBeGreaterThan(0))

    fireEvent.click(screen.getByRole('tab', { name: '模型修订谱系' }))
    expect(await screen.findByText(/0\.5 N 级夹力/)).toBeInTheDocument()
    expect(screen.getByText(/1\.38 s 时法向力跌到 0 N/)).toBeInTheDocument()
    expect(screen.getByText(/抬升段最小法向力 2\.16 N/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: '夹持力与指位移' }))
    const lab = await screen.findByLabelText('夹持力与指位移 遥测实验台')
    expect(within(lab).getByText('指驱动法向力（改版 vs 失载）')).toBeInTheDocument()
    await waitFor(() => {
      const grip = document.querySelector<HTMLElement>('[data-chart-id="carry-grip"]')
      expect(grip?.dataset.state).toBe('ready')
      expect(document.querySelector<HTMLElement>('[data-chart-id="carry-gap"]')?.dataset.state).toBe(
        'ready',
      )
    })
  })

  it('seeks the single clock from a real failure still and keeps the scene in sync', async () => {
    renderBenchmark('carry')
    await scene()
    const before = clock().getAttribute('aria-valuetext')
    fireEvent.click(screen.getByRole('tab', { name: '失载关键帧' }))
    const media = await screen.findByTestId('media-view')
    expect(media).toHaveAttribute('data-kind', 'image-grid')
    expect(media).toHaveAttribute('data-items', '2')
    expect(screen.getByText('失载瞬间 t=1.38 s')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '播放 失载瞬间 t=1.38 s' }))
    await waitFor(() => expect(clock().getAttribute('aria-valuetext')).not.toBe(before))
    expect(clock().getAttribute('aria-valuetext')).toContain('第 70 / 216 帧')

    fireEvent.click(screen.getByRole('tab', { name: '夹持与放置（改版）' }))
    const sceneAgain = await scene()
    await waitFor(() => expect(sceneAgain).toHaveAttribute('data-frame', '69'))
  }, 30_000)
})

describe('pole: impact bookmark and phase plane', () => {
  it('renders the real phase plane and jumps through the shared bookmark clock', async () => {
    const entry = renderBenchmark('pole')
    const view = await scene()
    expect(view).toHaveAttribute('data-world', runScene(entry, 'pole-tuned').worldId)
    expect(view).toHaveAttribute('data-camera', 'named:side:')

    fireEvent.click(screen.getByRole('tab', { name: '摆角与相平面' }))
    const lab = await screen.findByLabelText('摆角与相平面 遥测实验台')
    await waitFor(() => {
      expect(document.querySelector<HTMLElement>('[data-chart-id="pole-phase"]')?.dataset.state).toBe(
        'ready',
      )
      expect(document.querySelector<HTMLElement>('[data-chart-id="pole-angle"]')?.dataset.state).toBe(
        'ready',
      )
    })
    expect(within(lab).getByText('相平面（θ vs θ̇）')).toBeInTheDocument()
    const phase = document.querySelector<HTMLElement>('[data-chart-id="pole-phase"]')
    expect(phase).not.toBeNull()
    expect(phase?.querySelectorAll('.embodiment-chart__line[data-compare="true"]').length).toBe(1)
    expect(screen.getAllByTestId('phase-point-0').length).toBeGreaterThan(0)

    const studioBookmarks = screen.getByLabelText('书签')
    fireEvent.click(within(studioBookmarks).getByRole('button', { name: /^冲击时刻/ }))
    await waitFor(() => expect(clock().getAttribute('aria-valuetext')).toContain('第 251 / 621 帧'))
    expect(clock().getAttribute('aria-valuetext')).toMatch(/2\.49 s|2\.50 s/)
    fireEvent.click(screen.getByRole('tab', { name: '倒立摆抗冲击（调参）' }))
    const frame = Number((await scene()).getAttribute('data-frame'))
    expect(frame).toBeGreaterThanOrEqual(248)
    expect(frame).toBeLessThanOrEqual(252)
  }, 30_000)
})

describe('quad: gait media and follow camera', () => {
  it('plays the real offscreen video and multi-camera stills through one clock', async () => {
    const entry = renderBenchmark('quad')
    const view = await scene()
    expect(view).toHaveAttribute('data-world', runScene(entry, 'quad-gait').worldId)
    expect(view).toHaveAttribute('data-camera', 'follow::torso')
    expect(view).toHaveAttribute('data-overlays', 'contacts,trails,axes')

    fireEvent.click(screen.getByRole('tab', { name: '离屏渲染：越障过程' }))
    const video = await screen.findByTestId('media-view')
    expect(video).toHaveAttribute('data-kind', 'video')
    expect(video).toHaveAttribute('data-items', '1')
    const before = clock().getAttribute('aria-valuetext')
    fireEvent.click(screen.getByRole('button', { name: '播放 对角步态越障 · 真实离屏视频' }))
    await waitFor(() => expect(clock().getAttribute('aria-valuetext')).not.toBe(before))

    fireEvent.click(screen.getByRole('tab', { name: '离屏渲染：多机位关键帧' }))
    const stills = await screen.findByTestId('media-view')
    expect(stills).toHaveAttribute('data-kind', 'image-grid')
    expect(stills).toHaveAttribute('data-items', '4')
    expect(screen.getByText('越过障碍 t=5.80 s')).toBeInTheDocument()
    expect(screen.getByText('越障中段 t=3.60 s')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: '躯干位移与关节轨迹' }))
    const lab = await screen.findByLabelText('躯干位移与关节轨迹 遥测实验台')
    expect(within(lab).getByText('四足触地相序')).toBeInTheDocument()
    await waitFor(() => {
      expect(
        document.querySelector<HTMLElement>('[data-chart-id="quad-contacts"]')?.dataset.state,
      ).toBe('ready')
    })
  }, 30_000)
})

describe('mesh: STL, CAD and custom web on one run', () => {
  it('bridges the real STL and bound HTML while the badge separates truth domains', async () => {
    const entry = renderBenchmark('mesh')
    const view = await scene()
    expect(view).toHaveAttribute('data-world', runScene(entry, 'mesh-cam').worldId)
    expect(screen.getByText('自定义交互视图（非物理引擎实测）')).toBeInTheDocument()
    expect(screen.getAllByText('回执摘要一致').length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('tab', { name: 'CAD 资产与测距' }))
    const cad = await screen.findByTestId('model-view')
    const cadPath = cad.getAttribute('data-path') ?? ''
    expect(cadPath.replace(/\\/g, '/')).toMatch(/\.trylo\/out\/embodiment\/cad\/cam_lobe\.stl$/)
    expect(cad).toHaveAttribute('data-root', entry.workspaceRoot)
    expect(existsSync(cadPath)).toBe(true)

    fireEvent.click(screen.getByRole('tab', { name: '凸轮接触实验室（自定义页面）' }))
    const web = await screen.findByTestId('web-view')
    const webPath = web.getAttribute('data-path') ?? ''
    expect(webPath.replace(/\\/g, '/')).toMatch(/\.trylo\/out\/embodiment\/custom-web\/cam_contact_lab\.html$/)
    expect(web).toHaveAttribute('data-root', entry.workspaceRoot)
    expect(existsSync(webPath)).toBe(true)

    fireEvent.click(screen.getByRole('tab', { name: '凸轮角与从动件升程' }))
    const lab = await screen.findByLabelText('凸轮角与从动件升程 遥测实验台')
    await waitFor(() => {
      expect(document.querySelector<HTMLElement>('[data-chart-id="mesh-cam-angle"]')?.dataset.state).toBe(
        'ready',
      )
      expect(
        document.querySelector<HTMLElement>('[data-chart-id="mesh-follower-lift"]')?.dataset.state,
      ).toBe('ready')
    })
    expect(within(lab).getByText('从动件升程')).toBeInTheDocument()
  })

  it('keeps all four manifests on the same generic panel without per-benchmark branches', () => {
    for (const benchmark of ['carry', 'pole', 'quad', 'mesh'] as const) {
      const manifest = manifestOf(fixture(benchmark))
      expect(manifest.schema).toBe('trylo-embodiment-preview/1')
      expect(manifest.views.length).toBeGreaterThan(1)
      const runIds = new Set(
        manifest.views.flatMap((viewModule) =>
          'runId' in viewModule ? [viewModule.runId] : 'runIds' in viewModule ? viewModule.runIds : [],
        ),
      )
      for (const runId of runIds) {
        expect(existsSync(resolve(fixture(benchmark).workspaceRoot, '.trylo/out/embodiment/runs', runId, 'receipt.json'))).toBe(true)
      }
    }
  })
})
