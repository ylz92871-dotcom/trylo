/**
 * Frozen cross-language contract for effect-driven embodiment previews.
 *
 * The embodiment service (`desktop-services/toolchain/embodiment/manifest.py`)
 * and Desktop share one vocabulary: `trylo-embodiment-scene/1`,
 * `trylo-embodiment-replay/1`, `trylo-embodiment-receipt/1` and
 * `trylo-embodiment-preview/1`.
 *
 * Artifact paths are workspace-relative POSIX text. The host resolves them
 * beneath the project control root `.trylo/out/`; absolute paths, drive
 * letters, backslashes and `..` never reach a reader. Nothing in this file
 * names a specific task, body part, joint or object: geometry, channels and
 * view wiring are data, never schema fields.
 */

export type EmbodimentVerdict = 'pass' | 'fail' | 'unknown'
export type ManifestSeverity = 'info' | 'warn' | 'fail' | 'pass'

/** Static scene graph extracted from any compiled MJCF world. */
export interface UniversalSceneV1 {
  schema: 'trylo-embodiment-scene/1'
  worldId: string
  mjcfSha256: string
  units: {
    length: 'm'
    angle: 'rad'
    force: 'N'
    torque: 'Nm'
    time: 's'
  }
  world: {
    gravity: [number, number, number]
    timestepS: number
    boundsMeters: { min: [number, number, number]; max: [number, number, number] }
  }
  bodies: Array<{
    id: number
    name: string
    parentId: number
    massKg: number
    isStatic: boolean
  }>
  geoms: Array<{
    id: number
    name: string
    bodyId: number
    type: 'plane' | 'box' | 'sphere' | 'capsule' | 'cylinder' | 'ellipsoid' | 'mesh' | 'hfield'
    size: [number, number, number]
    localPos: [number, number, number]
    localQuatWxyz: [number, number, number, number]
    rgba: [number, number, number, number]
    /** Index into `meshes`; the triangles live in the sibling `meshes.v1.bin`. */
    meshRef?: string
    role: 'visual' | 'collision' | 'reference'
    group: number
  }>
  meshes: Record<
    string,
    {
      vertexCount: number
      triangleCount: number
      binaryBuffer: string
      byteOffset: number
      byteLength: number
    }
  >
  joints: Array<{
    id: number
    name: string
    bodyId: number
    type: 'free' | 'ball' | 'slide' | 'hinge'
    axis: [number, number, number]
    range?: [number, number]
    qposAdr: number
    qposDim: number
  }>
  actuators: Array<{
    id: number
    name: string
    jointName?: string
    ctrlRange?: [number, number]
    forceRange?: [number, number]
  }>
  sensors: Array<{
    id: number
    name: string
    type: string
    adr: number
    dim: number
  }>
  tendons: Array<{
    id: number
    name: string
    rgba: [number, number, number, number]
    widthM: number
  }>
  cameras: Array<{
    id: number
    name: string
    bodyId: number
    mode: string
    fovyDeg: number
    localPos: [number, number, number]
    localQuatWxyz: [number, number, number, number]
  }>
}

/**
 * Frame blocks in `replay.v1.bin`, in declaration order. Every value is a
 * little-endian Float32, so a frame is addressed by `index * strideBytes`.
 * `time` is always the first block with count 1.
 */
export type ReplayFrameField =
  | 'time'
  | 'dynamicBodyPos'
  | 'dynamicBodyQuatWxyz'
  | 'qpos'
  | 'qvel'
  | 'ctrl'
  | 'actuatorForce'
  | 'sensorData'

export interface ReplayFrameBlockV1 {
  field: ReplayFrameField
  count: number
}

/**
 * One named numeric channel carried by a frame block. `offset` is the float
 * offset inside that block; `dim` consecutive floats form one sample.
 */
export interface ReplayChannelV1 {
  channel: string
  field: Exclude<ReplayFrameField, 'time'>
  offset: number
  dim: number
  unit: string
}

export interface ReplayEventV1 {
  frame: number
  tS: number
  /** Free-form machine kind, such as a phase switch or an injected impulse. */
  kind: string
  label: string
  severity: ManifestSeverity
  data?: Record<string, number | string | boolean>
}

export interface ReplayContactV1 {
  pos: [number, number, number]
  normal: [number, number, number]
  forceNormalN: number
  forceTangentN: number
  geomA: number
  geomB: number
}

/** Sparse contact sampling: frames without an entry have no recorded contact. */
export interface ReplayContactFrameV1 {
  frame: number
  contacts: ReplayContactV1[]
}

/** `replay.v1.json`: index header for the binary frame stream. */
export interface ReplayMetaV1 {
  schema: 'trylo-embodiment-replay/1'
  runId: string
  sceneSha256: string
  frameCount: number
  sampleHz: number
  dynamicBodyIds: number[]
  frameLayout: ReplayFrameBlockV1[]
  /** Σ block counts × 4; readers verify it instead of trusting a second stride. */
  frameStrideBytes: number
  channelLayout: ReplayChannelV1[]
  sparseEvents: ReplayEventV1[]
  contactFrames: ReplayContactFrameV1[]
}

/** One hashed input registered by the sealed run receipt. */
export interface ReceiptArtifactV1 {
  name: 'scene' | 'replayMeta' | 'replayBin' | 'mjcf' | 'controller'
  path: string
  sha256: string
  bytes: number
}

/** Immutable proof of one platform-stepped simulation. */
export interface RunReceiptV1 {
  schema: 'trylo-embodiment-receipt/1'
  runId: string
  parentRunId?: string
  truthLevel: 'simulated'
  engine: { name: string; version: string; numpy?: string }
  digests: {
    mjcfSha256: string
    controllerSha256: string
    sceneSha256: string
    replayMetaSha256: string
    replayBinSha256: string
  }
  /** Every hashed input, with the exact path and byte count registered at seal time. */
  artifacts: ReceiptArtifactV1[]
  /** Content address of the five digests; changes with any input. */
  contentId: string
  /** Self-hash of the receipt body; changes with any receipt field. */
  receiptSha256: string
  execution: {
    status: 'completed' | 'diverged' | 'aborted' | 'error'
    stepsExecuted: number
    simTimeS: number
    physicsWarnings: string[]
    diverged: boolean
  }
  evaluation?: {
    verdict: EmbodimentVerdict
    objectiveSha256?: string
    failedAssertions?: string[]
  }
}

export type ManifestLayoutV1 = 'single' | 'stage-plus-inspector' | 'split-compare' | 'tabs'
export type OverlayKind = 'contacts' | 'trails' | 'axes' | 'collision-geoms' | 'tendons'

export interface Universal3DView {
  kind: 'universal-3d'
  id: string
  title: string
  runId: string
  /** Earlier run drawn as a ghost for a before/after overlay. */
  compareRunId?: string
  camera?: { mode: 'auto' | 'named' | 'follow'; name?: string; followBody?: string }
  overlays?: OverlayKind[]
  /** Body or site names; the scene graph resolves them at render time. */
  trailTargets?: string[]
}

export interface RenderedMediaItem {
  path: string
  label: string
  tStartS?: number
  tEndS?: number
  camera?: string
}

export interface RenderedMediaView {
  kind: 'rendered-media'
  id: string
  title: string
  runId: string
  mediaKind: 'video' | 'filmstrip' | 'image-grid'
  items: RenderedMediaItem[]
}

export interface TelemetrySeriesRef {
  channel: string
  label: string
  unit?: string
  role?: 'measured' | 'command' | 'effort' | 'threshold'
}

export interface TelemetryChart {
  id: string
  title: string
  type: 'timeseries' | 'phase-plane' | 'contact-timeline' | 'bar-summary'
  series: TelemetrySeriesRef[]
  /** Required for `phase-plane`: the channel plotted on the x axis. */
  xChannel?: string
  zeroLine?: boolean
}

export interface TelemetryLabView {
  kind: 'telemetry-lab'
  id: string
  title: string
  runId: string
  compareRunId?: string
  charts: TelemetryChart[]
}

export interface IterationSummaryRow {
  runId: string
  hypothesis: string
  change: string
  verdict: EmbodimentVerdict
  keyMetric: string
}

export interface IterationDiffView {
  kind: 'iteration-diff'
  id: string
  title: string
  runIds: string[]
  summaryRows: IterationSummaryRow[]
}

export interface CadModelView {
  kind: 'cad-model'
  id: string
  title: string
  path: string
}

export interface CustomWebView {
  kind: 'custom-web'
  id: string
  title: string
  entryHtmlPath: string
  /** Optional documented runs handed to the page as read-only JSON. */
  boundRunIds?: string[]
}

export type ViewModule =
  | Universal3DView
  | RenderedMediaView
  | TelemetryLabView
  | IterationDiffView
  | CadModelView
  | CustomWebView

export type ViewKind = ViewModule['kind']

export interface ManifestBookmarkV1 {
  label: string
  tS: number
  severity?: ManifestSeverity
  note?: string
}

export interface TruthBadgeV1 {
  /** Locked by the service from verified receipts; never taken on trust. */
  hasSimulatedEvidence: boolean
  /** True exactly when at least one `custom-web` view is present. */
  hasCustomArtifacts: boolean
  verdict?: EmbodimentVerdict
  /** One receipt per referenced run, workspace-relative. */
  receiptPaths: string[]
}

/** `embodiment-preview.v1.json`: how this result should be presented. */
export interface PresentationManifestV1 {
  schema: 'trylo-embodiment-preview/1'
  previewId: string
  title: string
  subtitle?: string
  /** Badge text only; never switches behavior. */
  domainTag?: string
  primaryRunId?: string
  layout: ManifestLayoutV1
  primaryViewId: string
  views: ViewModule[]
  bookmarks?: ManifestBookmarkV1[]
  truthBadge: TruthBadgeV1
}

/**
 * Handoff from a conversation result card to the shared preview rail.
 * `workspaceRoot` is the absolute host project root; every manifest path stays
 * relative to it.
 */
export interface EmbodimentSeed {
  schema: 'trylo-embodiment-seed/1'
  previewId: string
  workspaceRoot: string
  manifestPath: string
  manifest: PresentationManifestV1
}
