/**
 * Single state owner for one embodiment preview session.
 *
 * The published `PresentationManifest` names every view and run; this hook
 * validates it, loads each run's scene/replay/receipt on demand, keeps one
 * frame cursor for every modality, and owns the only live recompute request.
 * Readers receive immutable artifacts; recorded runs are never rewritten.
 *
 * Boundary: this hook reads only `.trylo/out/embodiment` beneath the seed's
 * workspace root and never executes a recompute itself. `rerun` is an
 * injected port so Desktop decides which host/MCP owner performs the work and
 * keeps the sandbox approval chain outside the view layer.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { readPreviewBinary } from '../../host-adapter/preview/resources'
import {
  ManifestValidationError,
  manifestRunIds,
  parsePresentationManifest,
  parsePresentationManifestJson,
} from './manifest'
import { ReplayValidationError, createReplayReader, type ReplayReader } from './replay-loader'
import type {
  EmbodimentVerdict,
  PresentationManifestV1,
  ReplayMetaV1,
  RunReceiptV1,
  UniversalSceneV1,
  ViewModule,
} from './types'

const EMBODIMENT_ROOT = '.trylo/out/embodiment'
const RUNS_ROOT = `${EMBODIMENT_ROOT}/runs`
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SHA256 = /^[0-9a-f]{64}$/
const GEOM_TYPES = [
  'plane',
  'box',
  'sphere',
  'capsule',
  'cylinder',
  'ellipsoid',
  'mesh',
  'hfield',
] as const
const GEOM_ROLES = ['visual', 'collision', 'reference'] as const
const EXECUTION_STATUS = ['completed', 'diverged', 'aborted', 'error'] as const
const VERDICTS: readonly EmbodimentVerdict[] = ['pass', 'fail', 'unknown']
const PLAYBACK_RATES = [0.25, 0.5, 1, 2, 4] as const
const CLOCK_TICK_MS = 40

export type SessionErrorCode =
  | 'invalid_utf8'
  | 'invalid_json'
  | 'invalid_scene'
  | 'invalid_receipt'
  | 'artifact_unreadable'
  | 'digest_unavailable'
  | 'digest_invalid'

export class EmbodimentSessionError extends Error {
  readonly code: SessionErrorCode
  readonly path: string

  constructor(code: SessionErrorCode, path: string, detail?: string) {
    super(detail === undefined ? `${code} at ${path}` : `${code} at ${path}: ${detail}`)
    this.name = 'EmbodimentSessionError'
    this.code = code
    this.path = path
  }
}

/** One filesystem boundary; tests and probes inject a fake owner. */
export interface EmbodimentArtifactIo {
  read(filePath: string, allowedRoot: string): Promise<Uint8Array>
  digest(bytes: Uint8Array): Promise<string>
}

export interface EmbodimentRerunRequest {
  readonly runId: string
}

export interface EmbodimentRerunOutcome {
  /** The fresh run written by the host, when one was sealed. */
  readonly runId?: string
  readonly status?: 'completed' | 'diverged' | 'aborted' | 'error'
  /** True when the source model/scene/controller/frames were reproduced. */
  readonly reproduced?: boolean
  readonly contentIdMatch?: boolean
  readonly simTimeS?: number
  readonly frameCount?: number
  readonly durationMs?: number
  readonly detail?: string
}

/**
 * The host-owned recompute boundary. Cancelling the signal must stop the
 * request; the hook marks the attempt canceled before the port settles so a
 * late completion never overwrites a newer state.
 */
export interface EmbodimentRerunPort {
  run(request: EmbodimentRerunRequest, signal: AbortSignal): Promise<EmbodimentRerunOutcome>
  cancel?(runId: string): void | Promise<void>
}

export interface EmbodimentSessionOptions {
  readonly io?: EmbodimentArtifactIo
  readonly rerun?: EmbodimentRerunPort | null
  readonly now?: () => number
  readonly initialViewId?: string
}

export type ReceiptCheckState = 'pending' | 'verified' | 'mismatch' | 'unavailable'

export interface ReceiptVerification {
  readonly state: ReceiptCheckState
  /** Artifact names whose declared digest was compared with the loaded bytes. */
  readonly checked: readonly string[]
  readonly mismatches: readonly string[]
  readonly receiptSha256?: string
  readonly reason?: string
}

export type RunStatus = 'loading' | 'ready' | 'error'

export interface RunArtifacts {
  readonly runId: string
  readonly status: RunStatus
  readonly origin: 'recorded' | 'rerun'
  readonly scene?: UniversalSceneV1
  readonly replay?: ReplayReader
  readonly receipt?: RunReceiptV1
  /** SHA-256 of the exact receipt.json bytes, for the visible evidence row. */
  readonly receiptSha256?: string
  readonly verification: ReceiptVerification
  readonly meshBuffer?: ArrayBuffer | null
  readonly replayError?: string
  readonly receiptError?: string
  readonly meshError?: string
  readonly errorCode?: string
  readonly errorMessage?: string
}

export interface ManifestState {
  readonly status: 'ready' | 'error'
  readonly manifest: PresentationManifestV1 | null
  /** Honest note when the seeded manifest stays in use. */
  readonly notice?: string
  readonly errorCode?: string
  readonly errorMessage?: string
}

export type RerunStatus = 'idle' | 'running' | 'canceled' | 'error'

export interface RerunState {
  readonly status: RerunStatus
  readonly runId?: string
  readonly message?: string
  readonly startedAt?: number
}

export interface LiveRerunRecord {
  readonly runId: string
  readonly outcome: EmbodimentRerunOutcome
  readonly at: number
}

const EMPTY_VERIFICATION: ReceiptVerification = {
  state: 'pending',
  checked: [],
  mismatches: [],
}

export const hostEmbodimentArtifactIo: EmbodimentArtifactIo = {
  read: (filePath, allowedRoot) => readPreviewBinary(filePath, allowedRoot),
  digest: async (bytes) => {
    const subtle = globalThis.crypto?.subtle
    if (subtle === undefined) {
      throw new EmbodimentSessionError(
        'digest_unavailable',
        'crypto.subtle',
        'WebCrypto is unavailable',
      )
    }
    const value = await subtle.digest('SHA-256', bytes)
    return Array.from(new Uint8Array(value), (entry) => entry.toString(16).padStart(2, '0')).join(
      '',
    )
  },
}

function absolutePath(workspaceRoot: string, relative: string): string {
  const root = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '')
  return `${root}/${relative}`
}

function runFile(runId: string, name: string): string {
  return `${RUNS_ROOT}/${runId}/${name}`
}

function clampFrame(index: number, count: number): number {
  if (count <= 0 || !Number.isFinite(index)) return 0
  return Math.min(Math.max(Math.trunc(index), 0), count - 1)
}

function errorCodeOf(error: unknown): string {
  if (error instanceof ManifestValidationError || error instanceof EmbodimentSessionError) {
    return error.code
  }
  if (error instanceof ReplayValidationError) return error.code
  return 'unknown_error'
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function decodeUtf8(bytes: Uint8Array, path: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new EmbodimentSessionError('invalid_utf8', path, '文本不是合法 UTF-8')
  }
}

function parseJsonText(text: string, path: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new EmbodimentSessionError('invalid_json', path, error.message)
    }
    throw error
  }
}

function asRecord(
  value: unknown,
  path: string,
  code: SessionErrorCode = 'invalid_scene',
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new EmbodimentSessionError(code, path, 'expected an object')
  }
  return value as Record<string, unknown>
}

function asArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value))
    throw new EmbodimentSessionError('invalid_scene', path, 'expected an array')
  return value
}

function asText(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new EmbodimentSessionError('invalid_scene', path, 'expected a non-empty string')
  }
  return value
}

function asInteger(value: unknown, path: string, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
    throw new EmbodimentSessionError('invalid_scene', path, 'expected an integer')
  }
  return value
}

function asFinite(value: unknown, path: string, minimum?: number): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    (minimum !== undefined && value < minimum)
  ) {
    throw new EmbodimentSessionError('invalid_scene', path, 'expected a finite number')
  }
  return value
}

function asTriple(value: unknown, path: string): [number, number, number] {
  const items = asArray(value, path)
  if (items.length !== 3)
    throw new EmbodimentSessionError('invalid_scene', path, 'expected three numbers')
  return [
    asFinite(items[0], `${path}[0]`),
    asFinite(items[1], `${path}[1]`),
    asFinite(items[2], `${path}[2]`),
  ]
}

/**
 * Boundary guard for the scene graph Desktop will render. It verifies every
 * field the viewer indexes; deep physical semantics stay with the compiler.
 */
export function parseSceneV1(payload: unknown): UniversalSceneV1 {
  const scene = asRecord(payload, 'scene')
  if (scene.schema !== 'trylo-embodiment-scene/1') {
    throw new EmbodimentSessionError('invalid_scene', 'scene.schema', 'unexpected schema')
  }
  asText(scene.worldId, 'scene.worldId')
  const mjcfSha256 = asText(scene.mjcfSha256, 'scene.mjcfSha256')
  if (!SHA256.test(mjcfSha256))
    throw new EmbodimentSessionError('invalid_scene', 'scene.mjcfSha256')
  const world = asRecord(scene.world, 'scene.world')
  asFinite(world.timestepS, 'scene.world.timestepS', Number.MIN_VALUE)
  const bounds = asRecord(world.boundsMeters, 'scene.world.boundsMeters')
  asTriple(bounds.min, 'scene.world.boundsMeters.min')
  asTriple(bounds.max, 'scene.world.boundsMeters.max')
  asTriple(world.gravity, 'scene.world.gravity')

  asArray(scene.bodies, 'scene.bodies').forEach((entry, index) => {
    const body = asRecord(entry, `scene.bodies[${index}]`)
    asInteger(body.id, `scene.bodies[${index}].id`)
    asText(body.name, `scene.bodies[${index}].name`)
    asInteger(body.parentId, `scene.bodies[${index}].parentId`, -1)
    asFinite(body.massKg, `scene.bodies[${index}].massKg`, 0)
    if (typeof body.isStatic !== 'boolean') {
      throw new EmbodimentSessionError('invalid_scene', `scene.bodies[${index}].isStatic`)
    }
  })

  asArray(scene.geoms, 'scene.geoms').forEach((entry, index) => {
    const geo = asRecord(entry, `scene.geoms[${index}]`)
    asInteger(geo.id, `scene.geoms[${index}].id`)
    asText(geo.name, `scene.geoms[${index}].name`)
    asInteger(geo.bodyId, `scene.geoms[${index}].bodyId`)
    if (!(GEOM_TYPES as readonly string[]).includes(String(geo.type))) {
      throw new EmbodimentSessionError('invalid_scene', `scene.geoms[${index}].type`)
    }
    asTriple(geo.size, `scene.geoms[${index}].size`)
    asTriple(geo.localPos, `scene.geoms[${index}].localPos`)
    const quat = asArray(geo.localQuatWxyz, `scene.geoms[${index}].localQuatWxyz`)
    if (quat.length !== 4)
      throw new EmbodimentSessionError('invalid_scene', `scene.geoms[${index}].localQuatWxyz`)
    quat.forEach((item, at) => asFinite(item, `scene.geoms[${index}].localQuatWxyz[${at}]`))
    const rgba = asArray(geo.rgba, `scene.geoms[${index}].rgba`)
    if (rgba.length !== 4)
      throw new EmbodimentSessionError('invalid_scene', `scene.geoms[${index}].rgba`)
    rgba.forEach((item, at) => asFinite(item, `scene.geoms[${index}].rgba[${at}]`))
    if (!(GEOM_ROLES as readonly string[]).includes(String(geo.role))) {
      throw new EmbodimentSessionError('invalid_scene', `scene.geoms[${index}].role`)
    }
    asInteger(geo.group, `scene.geoms[${index}].group`)
  })

  const meshes = asRecord(scene.meshes, 'scene.meshes')
  for (const [name, entry] of Object.entries(meshes)) {
    const mesh = asRecord(entry, `scene.meshes.${name}`)
    asInteger(mesh.vertexCount, `scene.meshes.${name}.vertexCount`)
    asInteger(mesh.triangleCount, `scene.meshes.${name}.triangleCount`)
    asText(mesh.binaryBuffer, `scene.meshes.${name}.binaryBuffer`)
    asInteger(mesh.byteOffset, `scene.meshes.${name}.byteOffset`)
    asInteger(mesh.byteLength, `scene.meshes.${name}.byteLength`)
  }

  for (const key of ['joints', 'actuators', 'sensors', 'tendons', 'cameras'] as const) {
    asArray(scene[key], `scene.${key}`)
  }
  // The remaining nested shape belongs to the compiler and viewer; every
  // array/identity field the viewer iterates was checked above.
  return payload as UniversalSceneV1
}

/** Minimal sealed-receipt guard for the viewer truth boundary. */
export function parseReceiptV1(payload: unknown, runId: string): RunReceiptV1 {
  const receipt = asRecord(payload, 'receipt', 'invalid_receipt')
  if (receipt.schema !== 'trylo-embodiment-receipt/1') {
    throw new EmbodimentSessionError('invalid_receipt', 'receipt.schema', 'unexpected schema')
  }
  if (receipt.runId !== runId) throw new EmbodimentSessionError('invalid_receipt', 'receipt.runId')
  if (receipt.truthLevel !== 'simulated') {
    throw new EmbodimentSessionError('invalid_receipt', 'receipt.truthLevel')
  }
  const engine = asRecord(receipt.engine, 'receipt.engine', 'invalid_receipt')
  asText(engine.name, 'receipt.engine.name')
  asText(engine.version, 'receipt.engine.version')
  const digests = asRecord(receipt.digests, 'receipt.digests', 'invalid_receipt')
  for (const key of [
    'mjcfSha256',
    'controllerSha256',
    'sceneSha256',
    'replayMetaSha256',
    'replayBinSha256',
  ] as const) {
    const value = digests[key]
    if (typeof value !== 'string' || !SHA256.test(value)) {
      throw new EmbodimentSessionError('invalid_receipt', `receipt.digests.${key}`)
    }
  }
  asArray(receipt.artifacts, 'receipt.artifacts').forEach((entry, index) => {
    const artifact = asRecord(entry, `receipt.artifacts[${index}]`, 'invalid_receipt')
    if (
      !['scene', 'replayMeta', 'replayBin', 'mjcf', 'controller'].includes(String(artifact.name))
    ) {
      throw new EmbodimentSessionError('invalid_receipt', `receipt.artifacts[${index}].name`)
    }
    asText(artifact.path, `receipt.artifacts[${index}].path`)
    if (typeof artifact.sha256 !== 'string' || !SHA256.test(artifact.sha256)) {
      throw new EmbodimentSessionError('invalid_receipt', `receipt.artifacts[${index}].sha256`)
    }
    asInteger(artifact.bytes, `receipt.artifacts[${index}].bytes`)
  })
  const execution = asRecord(receipt.execution, 'receipt.execution', 'invalid_receipt')
  if (!(EXECUTION_STATUS as readonly string[]).includes(String(execution.status))) {
    throw new EmbodimentSessionError('invalid_receipt', 'receipt.execution.status')
  }
  asInteger(execution.stepsExecuted, 'receipt.execution.stepsExecuted')
  asFinite(execution.simTimeS, 'receipt.execution.simTimeS', 0)
  asArray(execution.physicsWarnings, 'receipt.execution.physicsWarnings').forEach(
    (warning, index) => asText(warning, `receipt.execution.physicsWarnings[${index}]`),
  )
  if (receipt.evaluation !== undefined) {
    const evaluation = asRecord(receipt.evaluation, 'receipt.evaluation', 'invalid_receipt')
    if (!VERDICTS.includes(evaluation.verdict as EmbodimentVerdict)) {
      throw new EmbodimentSessionError('invalid_receipt', 'receipt.evaluation.verdict')
    }
  }
  return payload as RunReceiptV1
}

function runIdFromReceiptPath(path: string): string | null {
  const match =
    /^\.trylo\/out\/embodiment\/runs\/([A-Za-z0-9][A-Za-z0-9._-]*)\/receipt\.json$/.exec(path)
  return match?.[1] ?? null
}

function viewRunId(view: ViewModule): string | null {
  if (
    view.kind === 'universal-3d' ||
    view.kind === 'rendered-media' ||
    view.kind === 'telemetry-lab'
  ) {
    return view.runId
  }
  return null
}

function initialManifestState(seed: { manifest: PresentationManifestV1 }): ManifestState {
  try {
    return { status: 'ready', manifest: parsePresentationManifest(seed.manifest) }
  } catch (error) {
    return {
      status: 'error',
      manifest: null,
      errorCode: errorCodeOf(error),
      errorMessage: messageOf(error),
    }
  }
}

function initialViewId(manifest: PresentationManifestV1 | null, requested?: string): string | null {
  if (manifest === null) return null
  if (requested !== undefined && manifest.views.some((view) => view.id === requested))
    return requested
  return manifest.primaryViewId
}

function initialRunId(manifest: PresentationManifestV1 | null): string | null {
  if (manifest === null) return null
  if (manifest.primaryRunId !== undefined) return manifest.primaryRunId
  const view =
    manifest.views.find((entry) => entry.id === manifest.primaryViewId) ?? manifest.views[0]
  if (view === undefined) return null
  if (view.kind === 'iteration-diff') return view.runIds[0] ?? null
  return viewRunId(view)
}

async function verifyReceiptArtifacts(options: {
  io: EmbodimentArtifactIo
  receipt: RunReceiptV1
  receiptBytes: Uint8Array
  sceneBytes: Uint8Array
  replayMetaBytes: Uint8Array
  replayBinBytes: Uint8Array
  scene: UniversalSceneV1
  replayMeta: ReplayMetaV1
}): Promise<ReceiptVerification> {
  const { io, receipt } = options
  const checked = ['scene.v1.json', 'replay.v1.json', 'replay.v1.bin']
  try {
    const [receiptSha256, sceneSha256, metaSha256, binSha256] = await Promise.all([
      io.digest(options.receiptBytes),
      io.digest(options.sceneBytes),
      io.digest(options.replayMetaBytes),
      io.digest(options.replayBinBytes),
    ])
    for (const value of [receiptSha256, sceneSha256, metaSha256, binSha256]) {
      if (!SHA256.test(value))
        throw new EmbodimentSessionError('digest_invalid', 'digest', 'not a SHA-256 hex value')
    }
    const mismatches: string[] = []
    if (sceneSha256 !== receipt.digests.sceneSha256) mismatches.push('scene.v1.json')
    if (metaSha256 !== receipt.digests.replayMetaSha256) mismatches.push('replay.v1.json')
    if (binSha256 !== receipt.digests.replayBinSha256) mismatches.push('replay.v1.bin')
    if (options.scene.mjcfSha256 !== receipt.digests.mjcfSha256) mismatches.push('scene.mjcfSha256')
    if (options.replayMeta.sceneSha256 !== receipt.digests.sceneSha256) {
      mismatches.push('replay.sceneSha256')
    }
    return {
      state: mismatches.length > 0 ? 'mismatch' : 'verified',
      checked,
      mismatches,
      receiptSha256,
      ...(mismatches.length === 0 ? {} : { reason: '文件字节与回执登记摘要不一致' }),
    }
  } catch (error) {
    return {
      state: 'unavailable',
      checked,
      mismatches: [],
      reason: `${errorCodeOf(error)}：${messageOf(error)}`,
    }
  }
}

interface Settled<T> {
  readonly ok: boolean
  readonly value?: T
  readonly error?: unknown
}

async function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await promise }
  } catch (error) {
    return { ok: false, error }
  }
}

export interface EmbodimentSession {
  readonly manifestState: ManifestState
  readonly manifest: PresentationManifestV1 | null
  readonly views: readonly ViewModule[]
  readonly activeViewId: string | null
  readonly activeView: ViewModule | null
  readonly activeRunId: string | null
  readonly compareRunId: string | null
  readonly runs: Readonly<Record<string, RunArtifacts>>
  readonly frameIndex: number
  readonly frameCount: number
  readonly timeS: number
  readonly playing: boolean
  readonly playbackRate: number
  readonly rerunState: RerunState
  readonly lastRerun: LiveRerunRecord | null
  readonly refreshingManifest: boolean
  readonly selectView: (viewId: string) => void
  readonly selectRun: (runId: string) => void
  readonly setCompareRun: (runId?: string | null) => void
  readonly seekFrame: (frameIndex: number) => void
  readonly seekTimeS: (timeS: number) => void
  readonly stepFrames: (delta: number) => void
  readonly setPlaying: (playing: boolean) => void
  readonly togglePlaying: () => void
  readonly setPlaybackRate: (rate: number) => void
  readonly openEvidence: (runId: string, frameIndex: number, timeS: number) => void
  readonly frameForRun: (runId: string) => number
  readonly ensureRun: (runId: string) => void
  readonly retryRun: (runId: string) => void
  readonly ensureAllRuns: () => void
  readonly rerun: (runId?: string) => Promise<void>
  readonly cancelRerun: () => void
  readonly reloadManifest: () => Promise<void>
}

/**
 * One session owner. The returned object is safe to project into both Code
 * and Work rails: it owns no DOM, no approval and no persistence.
 */
export function useEmbodimentSession(
  seed: {
    workspaceRoot: string
    manifestPath: string
    previewId: string
    manifest: PresentationManifestV1
  },
  options: EmbodimentSessionOptions = {},
): EmbodimentSession {
  const seedRef = useRef(seed)
  seedRef.current = seed
  const ioRef = useRef<EmbodimentArtifactIo>(options.io ?? hostEmbodimentArtifactIo)
  ioRef.current = options.io ?? hostEmbodimentArtifactIo
  const rerunRef = useRef<EmbodimentRerunPort | null>(options.rerun ?? null)
  rerunRef.current = options.rerun ?? null
  const nowRef = useRef<() => number>(options.now ?? (() => Date.now()))
  nowRef.current = options.now ?? (() => Date.now())
  const seedKey = `${seed.workspaceRoot}\u0000${seed.manifestPath}\u0000${seed.previewId}`

  const [manifestState, setManifestState] = useState<ManifestState>(() =>
    initialManifestState(seed),
  )
  const manifestRef = useRef<PresentationManifestV1 | null>(manifestState.manifest)
  manifestRef.current = manifestState.manifest
  const [refreshingManifest, setRefreshingManifest] = useState(false)

  const initial = manifestState.manifest
  const [activeViewId, setActiveViewId] = useState<string | null>(() =>
    initialViewId(initial, options.initialViewId),
  )
  const [activeRunId, setActiveRunId] = useState<string | null>(() => initialRunId(initial))
  const [compareRunId, setCompareRunId] = useState<string | null>(null)
  const [frameIndex, setFrameIndex] = useState(0)
  const [playing, setPlayingState] = useState(false)
  const [playbackRate, setPlaybackRateState] = useState(1)
  const [runStates, setRunStates] = useState<Record<string, RunArtifacts>>({})
  const [rerunState, setRerunState] = useState<RerunState>({ status: 'idle' })
  const [lastRerun, setLastRerun] = useState<LiveRerunRecord | null>(null)

  const activeViewIdRef = useRef(activeViewId)
  activeViewIdRef.current = activeViewId
  const activeRunIdRef = useRef(activeRunId)
  activeRunIdRef.current = activeRunId
  const frameIndexRef = useRef(frameIndex)
  frameIndexRef.current = frameIndex
  const pendingTimeSRef = useRef<number | null>(null)
  const runsRef = useRef<Record<string, RunArtifacts>>(runStates)
  runsRef.current = runStates
  const inflightRef = useRef<Set<string>>(new Set())
  const generationRef = useRef(0)
  const rerunControllerRef = useRef<AbortController | null>(null)
  const rerunGenerationRef = useRef(0)
  const rerunRunRef = useRef<string | null>(null)

  const activeView = useMemo(() => {
    const manifest = manifestState.manifest
    if (manifest === null) return null
    const found = manifest.views.find((view) => view.id === activeViewId)
    return (
      found ??
      manifest.views.find((view) => view.id === manifest.primaryViewId) ??
      manifest.views[0] ??
      null
    )
  }, [manifestState.manifest, activeViewId])
  const activeRun = activeRunId === null ? undefined : runStates[activeRunId]
  const activeReplay = activeRun?.replay ?? null
  const frameCount = activeReplay?.frameCount ?? 0
  const frame = clampFrame(frameIndex, frameCount)
  const timeS = activeReplay === null ? 0 : activeReplay.timeAt(frame)

  const activeReplayRef = useRef<ReplayReader | null>(activeReplay)
  activeReplayRef.current = activeReplay

  const commitRun = useCallback((run: RunArtifacts) => {
    const previous = runsRef.current[run.runId]
    if (previous?.replay !== undefined && previous.replay !== run.replay) previous.replay.dispose()
    const next = { ...runsRef.current, [run.runId]: run }
    runsRef.current = next
    setRunStates(next)
  }, [])

  const resetRuns = useCallback(() => {
    for (const run of Object.values(runsRef.current)) run.replay?.dispose()
    runsRef.current = {}
    inflightRef.current.clear()
    setRunStates({})
  }, [])

  const applyFrame = useCallback((index: number) => {
    const replay = activeReplayRef.current
    const next = clampFrame(index, replay?.frameCount ?? 0)
    frameIndexRef.current = next
    setFrameIndex(next)
  }, [])

  const loadRun = useCallback(
    async (runId: string, force = false): Promise<void> => {
      if (!SAFE_ID.test(runId)) return
      const generation = generationRef.current
      const existing = runsRef.current[runId]
      if (!force && existing !== undefined) return
      const inflightKey = `${generation}:${runId}`
      if (inflightRef.current.has(inflightKey)) return
      inflightRef.current.add(inflightKey)
      commitRun({ runId, status: 'loading', origin: 'recorded', verification: EMPTY_VERIFICATION })

      const root = seedRef.current.workspaceRoot
      const read = (relative: string): Promise<Uint8Array> =>
        ioRef.current.read(absolutePath(root, relative), root)
      try {
        // Scene is the only mandatory artifact; a run without it cannot render.
        const sceneBytes = await read(runFile(runId, 'scene.v1.json'))
        const sceneText = decodeUtf8(sceneBytes, 'scene.v1.json')
        const scene = parseSceneV1(parseJsonText(sceneText, 'scene.v1.json'))

        const [metaRead, binRead, receiptRead, meshRead] = await Promise.all([
          settle(read(runFile(runId, 'replay.v1.json'))),
          settle(read(runFile(runId, 'replay.v1.bin'))),
          settle(read(runFile(runId, 'receipt.json'))),
          Object.keys(scene.meshes).length > 0
            ? settle(read(runFile(runId, 'meshes.v1.bin')))
            : Promise.resolve({ ok: true, value: undefined } as Settled<Uint8Array | undefined>),
        ])
        if (generation !== generationRef.current) return

        let replay: ReplayReader | undefined
        let replayMeta: ReplayMetaV1 | undefined
        let replayError: string | undefined
        if (
          metaRead.ok &&
          metaRead.value !== undefined &&
          binRead.ok &&
          binRead.value !== undefined
        ) {
          try {
            const metaText = decodeUtf8(metaRead.value, 'replay.v1.json')
            replay = createReplayReader(metaText, binRead.value.slice().buffer)
            replayMeta = replay.meta
            if (replay.meta.runId !== runId) {
              replayError = 'replay_run_id_mismatch：回放属于另一个运行'
              replay.dispose()
              replay = undefined
              replayMeta = undefined
            }
          } catch (error) {
            replayError = `${errorCodeOf(error)}：${messageOf(error)}`
          }
        } else {
          const failure = metaRead.ok ? binRead.error : metaRead.error
          replayError =
            failure === undefined
              ? 'replay 文件缺失'
              : `${errorCodeOf(failure)}：${messageOf(failure)}`
        }

        let receipt: RunReceiptV1 | undefined
        let receiptError: string | undefined
        if (receiptRead.ok && receiptRead.value !== undefined) {
          try {
            receipt = parseReceiptV1(
              parseJsonText(decodeUtf8(receiptRead.value, 'receipt.json'), 'receipt.json'),
              runId,
            )
          } catch (error) {
            receiptError = `${errorCodeOf(error)}：${messageOf(error)}`
          }
        } else if (receiptRead.error !== undefined) {
          receiptError = `${errorCodeOf(receiptRead.error)}：${messageOf(receiptRead.error)}`
        }

        let meshBuffer: ArrayBuffer | null = null
        let meshError: string | undefined
        if (meshRead.ok && meshRead.value !== undefined) meshBuffer = meshRead.value.slice().buffer
        else if (meshRead.error !== undefined)
          meshError = `${errorCodeOf(meshRead.error)}：${messageOf(meshRead.error)}`

        let verification: ReceiptVerification = {
          state: 'unavailable',
          checked: [],
          mismatches: [],
          reason: receiptError ?? '缺少可供核验的 receipt.json',
        }
        if (
          receiptRead.ok &&
          receiptRead.value !== undefined &&
          receipt !== undefined &&
          replayMeta !== undefined &&
          metaRead.value !== undefined &&
          binRead.value !== undefined
        ) {
          verification = await verifyReceiptArtifacts({
            io: ioRef.current,
            receipt,
            receiptBytes: receiptRead.value,
            sceneBytes,
            replayMetaBytes: metaRead.value,
            replayBinBytes: binRead.value,
            scene,
            replayMeta,
          })
        } else if (receipt !== undefined) {
          verification = {
            state: 'unavailable',
            checked: [],
            mismatches: [],
            reason: '回放不可读，无法核对回执摘要',
          }
        }
        if (generation !== generationRef.current) {
          replay?.dispose()
          return
        }
        commitRun({
          runId,
          status: 'ready',
          origin: 'recorded',
          scene,
          verification,
          meshBuffer,
          ...(replay === undefined ? {} : { replay }),
          ...(receipt === undefined ? {} : { receipt }),
          ...(verification.receiptSha256 === undefined
            ? {}
            : { receiptSha256: verification.receiptSha256 }),
          ...(replayError === undefined ? {} : { replayError }),
          ...(receiptError === undefined ? {} : { receiptError }),
          ...(meshError === undefined ? {} : { meshError }),
        })
      } catch (error) {
        if (generation !== generationRef.current) return
        commitRun({
          runId,
          status: 'error',
          origin: 'recorded',
          verification: {
            state: 'unavailable',
            checked: [],
            mismatches: [],
            reason: messageOf(error),
          },
          errorCode: errorCodeOf(error),
          errorMessage: messageOf(error),
        })
      } finally {
        inflightRef.current.delete(inflightKey)
      }
    },
    [commitRun],
  )

  const ensureRun = useCallback(
    (runId: string) => {
      if (!SAFE_ID.test(runId)) return
      void loadRun(runId)
    },
    [loadRun],
  )

  const retryRun = useCallback(
    (runId: string) => {
      if (!SAFE_ID.test(runId)) return
      void loadRun(runId, true)
    },
    [loadRun],
  )

  const ensureAllRuns = useCallback(() => {
    const manifest = manifestRef.current
    if (manifest === null) return
    for (const runId of manifestRunIds(manifest)) void loadRun(runId)
  }, [loadRun])

  const currentTimeOf = useCallback((): number | null => {
    const runId = activeRunIdRef.current
    const replay = runId === null ? undefined : runsRef.current[runId]?.replay
    if (replay !== undefined && replay !== null) {
      return replay.timeAt(clampFrame(frameIndexRef.current, replay.frameCount))
    }
    return pendingTimeSRef.current
  }, [])

  const frameForRun = useCallback(
    (runId: string): number => {
      const sessionTimeS = currentTimeOf()
      if (sessionTimeS === null) return frameIndexRef.current
      const target = runsRef.current[runId]?.replay
      if (target === undefined) return frameIndexRef.current
      return target.indexAtTime(sessionTimeS)
    },
    [currentTimeOf],
  )

  const abortRerun = useCallback((reason: 'run-switch' | 'seed' | 'user'): boolean => {
    const controller = rerunControllerRef.current
    if (controller === null) return false
    rerunGenerationRef.current += 1
    rerunControllerRef.current = null
    const runId = rerunRunRef.current
    rerunRunRef.current = null
    controller.abort()
    if (runId !== null && rerunRef.current?.cancel !== undefined) {
      // Cancellation is best effort; the hook's state is authoritative even
      // when the host cancel call fails or arrives late.
      void Promise.resolve(rerunRef.current.cancel(runId)).catch(() => undefined)
    }
    const messages = {
      'run-switch': '因切换运行，已中止本次重跑。',
      seed: '预览已重新打开，已中止上一次重跑。',
      user: '已中止本次重跑。',
    } as const
    setRerunState({
      status: 'canceled',
      ...(runId === null ? {} : { runId }),
      message: messages[reason],
    })
    return true
  }, [])

  const switchRun = useCallback(
    (runId: string, timeSOverride?: number) => {
      if (!SAFE_ID.test(runId)) return
      if (activeRunIdRef.current === runId) {
        if (timeSOverride !== undefined) {
          const replay = runsRef.current[runId]?.replay
          if (replay === undefined) {
            pendingTimeSRef.current = timeSOverride
          } else {
            pendingTimeSRef.current = null
            applyFrame(replay.indexAtTime(timeSOverride))
          }
        }
        void loadRun(runId)
        return
      }
      const keepTimeS = timeSOverride ?? currentTimeOf()
      abortRerun('run-switch')
      activeRunIdRef.current = runId
      setActiveRunId(runId)
      pendingTimeSRef.current = keepTimeS
      frameIndexRef.current = 0
      setFrameIndex(0)
      void loadRun(runId)
    },
    [abortRerun, applyFrame, currentTimeOf, loadRun],
  )

  const selectRun = useCallback(
    (runId: string) => {
      switchRun(runId)
    },
    [switchRun],
  )

  const setCompareRun = useCallback(
    (runId?: string | null) => {
      if (runId === undefined || runId === null) {
        setCompareRunId(null)
        return
      }
      if (!SAFE_ID.test(runId)) return
      setCompareRunId(runId)
      void loadRun(runId)
    },
    [loadRun],
  )

  const selectView = useCallback(
    (viewId: string) => {
      const manifest = manifestRef.current
      if (manifest === null) return
      const view = manifest.views.find((entry) => entry.id === viewId)
      if (view === undefined) return
      activeViewIdRef.current = viewId
      setActiveViewId(viewId)
      const runId = viewRunId(view)
      if (runId !== null) {
        switchRun(runId)
        setCompareRunId(
          view.kind === 'universal-3d' || view.kind === 'telemetry-lab'
            ? (view.compareRunId ?? null)
            : null,
        )
        return
      }
      if (view.kind === 'iteration-diff') {
        const current = activeRunIdRef.current
        if (current === null || !view.runIds.includes(current))
          switchRun(view.runIds[0] ?? current ?? '')
        setCompareRunId(null)
        return
      }
      if (view.kind === 'custom-web' && view.boundRunIds !== undefined) {
        for (const runId of view.boundRunIds) void loadRun(runId)
      }
    },
    [loadRun, switchRun],
  )

  const openEvidence = useCallback(
    (runId: string, _frameIndex: number, timeS: number) => {
      if (!SAFE_ID.test(runId)) return
      switchRun(runId, Number.isFinite(timeS) ? timeS : undefined)
    },
    [switchRun],
  )

  const seekFrame = useCallback(
    (index: number) => {
      const replay = activeReplayRef.current
      if (replay === null) return
      pendingTimeSRef.current = null
      applyFrame(index)
    },
    [applyFrame],
  )

  const seekTimeS = useCallback(
    (timeS: number) => {
      if (!Number.isFinite(timeS)) return
      const replay = activeReplayRef.current
      if (replay === null) {
        pendingTimeSRef.current = timeS
        return
      }
      pendingTimeSRef.current = null
      applyFrame(replay.indexAtTime(timeS))
    },
    [applyFrame],
  )

  const stepFrames = useCallback(
    (delta: number) => {
      const replay = activeReplayRef.current
      if (replay === null || !Number.isFinite(delta)) return
      applyFrame(frameIndexRef.current + Math.trunc(delta))
    },
    [applyFrame],
  )

  const setPlaying = useCallback((next: boolean) => {
    if (next && activeReplayRef.current === null) return
    setPlayingState(next)
  }, [])

  const togglePlaying = useCallback(() => {
    setPlayingState((current) => {
      if (!current && activeReplayRef.current === null) return false
      return !current
    })
  }, [])

  const setPlaybackRate = useCallback((rate: number) => {
    if (!Number.isFinite(rate)) return
    setPlaybackRateState(Math.min(Math.max(rate, 0.25), 4))
  }, [])

  const rerun = useCallback(async (runId?: string): Promise<void> => {
    const port = rerunRef.current
    const target = runId ?? activeRunIdRef.current
    if (port === null || target === null || !SAFE_ID.test(target)) return
    if (rerunControllerRef.current !== null) return
    const run = runsRef.current[target]
    if (run?.receipt === undefined) {
      setRerunState({
        status: 'error',
        runId: target,
        message: '该运行没有可供核验的 receipt.json，无法重跑。',
      })
      return
    }
    const controller = new AbortController()
    const generation = rerunGenerationRef.current + 1
    rerunGenerationRef.current = generation
    rerunControllerRef.current = controller
    rerunRunRef.current = target
    setRerunState({ status: 'running', runId: target, startedAt: nowRef.current() })
    try {
      const outcome = await port.run({ runId: target }, controller.signal)
      if (generation !== rerunGenerationRef.current || controller.signal.aborted) return
      rerunControllerRef.current = null
      rerunRunRef.current = null
      if (outcome.status === 'aborted') {
        setRerunState({ status: 'canceled', runId: target, message: '重跑已被宿主中止。' })
        return
      }
      if (outcome.status === 'error') {
        setRerunState({ status: 'error', runId: target, message: outcome.detail ?? '重跑失败' })
        return
      }
      setLastRerun({ runId: target, outcome, at: nowRef.current() })
      setRerunState({ status: 'idle' })
    } catch (error) {
      if (generation !== rerunGenerationRef.current || controller.signal.aborted) return
      rerunControllerRef.current = null
      rerunRunRef.current = null
      setRerunState({ status: 'error', runId: target, message: messageOf(error) })
    } finally {
      if (rerunControllerRef.current === controller) rerunControllerRef.current = null
    }
  }, [])

  const cancelRerun = useCallback(() => {
    abortRerun('user')
  }, [abortRerun])

  const refreshManifest = useCallback(
    async (generation: number) => {
      setRefreshingManifest(true)
      try {
        const workspaceRoot = seedRef.current.workspaceRoot
        const bytes = await ioRef.current.read(
          absolutePath(workspaceRoot, seedRef.current.manifestPath),
          workspaceRoot,
        )
        if (generation !== generationRef.current) return
        const next = parsePresentationManifestJson(decodeUtf8(bytes, 'manifest'))
        const previous = manifestRef.current
        const changed = previous === null || JSON.stringify(previous) !== JSON.stringify(next)
        const notice =
          previous === null
            ? undefined
            : changed
              ? '已载入 .trylo/out 中最新的发布清单。'
              : undefined
        manifestRef.current = next
        setManifestState({
          status: 'ready',
          manifest: next,
          ...(notice === undefined ? {} : { notice }),
        })
        if (changed) {
          resetRuns()
          const viewId = initialViewId(next)
          const runId = initialRunId(next)
          activeViewIdRef.current = viewId
          setActiveViewId(viewId)
          activeRunIdRef.current = runId
          setActiveRunId(runId)
          setCompareRunId(null)
          pendingTimeSRef.current = null
          frameIndexRef.current = 0
          setFrameIndex(0)
          setPlayingState(false)
          if (runId !== null) void loadRun(runId)
        }
      } catch (error) {
        if (generation !== generationRef.current) return
        const message = `${errorCodeOf(error)}：${messageOf(error)}`
        setManifestState((current) =>
          current.manifest !== null
            ? { ...current, notice: `无法读取最新发布清单，沿用消息内清单（${message}）` }
            : {
                status: 'error',
                manifest: null,
                errorCode: errorCodeOf(error),
                errorMessage: message,
              },
        )
      } finally {
        if (generation === generationRef.current) setRefreshingManifest(false)
      }
    },
    [loadRun, resetRuns],
  )

  const reloadManifest = useCallback(async () => {
    await refreshManifest(generationRef.current)
  }, [refreshManifest])

  // One effect owns the seed lifecycle: reset artifacts, then re-read the
  // published manifest so a stale seed cannot silently outlive its file.
  useEffect(() => {
    const inflight = inflightRef.current
    const generation = generationRef.current + 1
    generationRef.current = generation
    resetRuns()
    abortRerun('seed')
    rerunGenerationRef.current += 1
    const fresh = initialManifestState(seedRef.current)
    manifestRef.current = fresh.manifest
    setManifestState(fresh)
    const viewId = initialViewId(fresh.manifest, options.initialViewId)
    const runId = initialRunId(fresh.manifest)
    activeViewIdRef.current = viewId
    setActiveViewId(viewId)
    activeRunIdRef.current = runId
    setActiveRunId(runId)
    setCompareRunId(null)
    setRerunState({ status: 'idle' })
    setLastRerun(null)
    pendingTimeSRef.current = null
    frameIndexRef.current = 0
    setFrameIndex(0)
    setPlayingState(false)
    void refreshManifest(generation)
    return () => {
      if (generationRef.current !== generation) return
      generationRef.current += 1
      const controller = rerunControllerRef.current
      if (controller !== null) {
        rerunGenerationRef.current += 1
        rerunControllerRef.current = null
        const runId = rerunRunRef.current
        rerunRunRef.current = null
        controller.abort()
        if (runId !== null && rerunRef.current?.cancel !== undefined) {
          void Promise.resolve(rerunRef.current.cancel(runId)).catch(() => undefined)
        }
      }
      for (const run of Object.values(runsRef.current)) run.replay?.dispose()
      runsRef.current = {}
      inflight.clear()
    }
    // The seed is identified by its published preview, not object identity:
    // a caller may rebuild the same seed every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seedKey])

  // Load the active run and every run the active view names.
  useEffect(() => {
    if (activeRunId !== null) void loadRun(activeRunId)
    if (activeView === null) return
    for (const runId of manifestRunIdsOfView(activeView)) void loadRun(runId)
  }, [activeRunId, activeView, loadRun])

  // A newly opened replay either applies the time the previous run was at,
  // or clamps an inherited frame index into its own frame count.
  useEffect(() => {
    if (activeReplay === null) return
    const pending = pendingTimeSRef.current
    if (pending !== null) {
      pendingTimeSRef.current = null
      applyFrame(activeReplay.indexAtTime(pending))
      return
    }
    applyFrame(frameIndexRef.current)
  }, [activeReplay, applyFrame])

  useEffect(() => {
    if (playing && activeReplay === null) setPlayingState(false)
  }, [playing, activeReplay])

  // The single clock. Every view reads this frame cursor; none advances it.
  useEffect(() => {
    if (!playing || activeReplay === null) return
    const replay = activeReplay
    let last = nowRef.current()
    let accumulator = 0
    const timer = setInterval(() => {
      const stamp = nowRef.current()
      const deltaMs = Math.max(0, stamp - last)
      last = stamp
      accumulator += (deltaMs / 1000) * playbackRate * replay.sampleHz
      const whole = Math.floor(accumulator)
      if (whole <= 0) return
      accumulator -= whole
      const next = frameIndexRef.current + whole
      if (next >= replay.frameCount - 1) {
        applyFrame(replay.frameCount - 1)
        setPlayingState(false)
        return
      }
      applyFrame(next)
    }, CLOCK_TICK_MS)
    return () => clearInterval(timer)
  }, [playing, activeReplay, playbackRate, applyFrame])

  // A manifest refresh that removed the selected view must not leave a
  // dangling active id; fall back to the declared primary view.
  useEffect(() => {
    const manifest = manifestState.manifest
    if (manifest === null) return
    if (manifest.views.some((view) => view.id === activeViewIdRef.current)) return
    const view =
      manifest.views.find((entry) => entry.id === manifest.primaryViewId) ?? manifest.views[0]
    if (view === undefined) return
    activeViewIdRef.current = view.id
    setActiveViewId(view.id)
    const runId = viewRunId(view)
    if (runId !== null && activeRunIdRef.current === null) switchRun(runId)
  }, [manifestState.manifest, switchRun])

  const views = manifestState.manifest?.views ?? []
  return {
    manifestState,
    manifest: manifestState.manifest,
    views,
    activeViewId,
    activeView,
    activeRunId,
    compareRunId,
    runs: runStates,
    frameIndex: frame,
    frameCount,
    timeS,
    playing,
    playbackRate,
    rerunState,
    lastRerun,
    refreshingManifest,
    selectView,
    selectRun,
    setCompareRun,
    seekFrame,
    seekTimeS,
    stepFrames,
    setPlaying,
    togglePlaying,
    setPlaybackRate,
    openEvidence,
    frameForRun,
    ensureRun,
    retryRun,
    ensureAllRuns,
    rerun,
    cancelRerun,
    reloadManifest,
  }
}

function manifestRunIdsOfView(view: ViewModule): string[] {
  if (view.kind === 'universal-3d' || view.kind === 'telemetry-lab') {
    return view.compareRunId === undefined ? [view.runId] : [view.runId, view.compareRunId]
  }
  if (view.kind === 'rendered-media') return [view.runId]
  if (view.kind === 'iteration-diff') return view.runIds
  if (view.kind === 'custom-web') return view.boundRunIds ?? []
  return []
}

export { runIdFromReceiptPath, PLAYBACK_RATES, EMBODIMENT_ROOT, RUNS_ROOT }
