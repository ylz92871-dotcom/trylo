/**
 * Fail-closed runtime parser for `trylo-embodiment-preview/1` payloads.
 *
 * The service locks `truthBadge` while publishing; this module re-derives the
 * same invariants from the received JSON so a stale, truncated or tampered
 * manifest cannot claim simulated evidence, smuggle a path outside
 * `.trylo/out/`, or name a view kind Desktop cannot render. Unknown extra keys
 * are ignored for forward compatibility; every known field is validated.
 */
import type {
  CadModelView,
  CustomWebView,
  EmbodimentVerdict,
  IterationDiffView,
  IterationSummaryRow,
  ManifestBookmarkV1,
  ManifestLayoutV1,
  ManifestSeverity,
  OverlayKind,
  PresentationManifestV1,
  RenderedMediaItem,
  RenderedMediaView,
  TelemetryChart,
  TelemetryLabView,
  TelemetrySeriesRef,
  TruthBadgeV1,
  Universal3DView,
  ViewModule,
} from './types'

export type ManifestErrorCode =
  | 'invalid_json'
  | 'missing_field'
  | 'invalid_type'
  | 'invalid_value'
  | 'invalid_number'
  | 'invalid_path'
  | 'path_outside_controlled_root'
  | 'empty_views'
  | 'unknown_view_kind'
  | 'unknown_layout'
  | 'duplicate_view_id'
  | 'duplicate_chart_id'
  | 'unknown_primary_view'
  | 'receipt_mismatch'
  | 'forged_truth_badge'

export class ManifestValidationError extends Error {
  readonly code: ManifestErrorCode
  readonly path: string

  constructor(code: ManifestErrorCode, path: string, detail?: string) {
    super(detail ? `${code} at ${path}: ${detail}` : `${code} at ${path}`)
    this.name = 'ManifestValidationError'
    this.code = code
    this.path = path
  }
}

const MANIFEST_SCHEMA = 'trylo-embodiment-preview/1'
const CONTROLLED_ROOT = '.trylo/out/'
const EMBODIMENT_ROOT = '.trylo/out/embodiment/'
const RECEIPT_PATTERN =
  /^\.trylo\/out\/embodiment\/runs\/([A-Za-z0-9][A-Za-z0-9._-]*)\/receipt\.json$/
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const WINDOWS_RESERVED = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'CLOCK$',
  'CONIN$',
  'CONOUT$',
  ...Array.from({ length: 9 }, (_, index) => `COM${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `LPT${index + 1}`),
])

function windowsAlias(name: string): boolean {
  const stem = name.split('.', 1)[0]?.toUpperCase() ?? ''
  return WINDOWS_RESERVED.has(stem) || name.endsWith(' ') || name.endsWith('.')
}

const LAYOUTS: readonly ManifestLayoutV1[] = [
  'single',
  'stage-plus-inspector',
  'split-compare',
  'tabs',
]
const VIEW_KINDS = [
  'universal-3d',
  'rendered-media',
  'telemetry-lab',
  'iteration-diff',
  'cad-model',
  'custom-web',
] as const
const OVERLAYS: readonly OverlayKind[] = [
  'contacts',
  'trails',
  'axes',
  'collision-geoms',
  'tendons',
]
const MEDIA_KINDS = ['video', 'filmstrip', 'image-grid'] as const
const CHART_TYPES = ['timeseries', 'phase-plane', 'contact-timeline', 'bar-summary'] as const
const SERIES_ROLES = ['measured', 'command', 'effort', 'threshold'] as const
const CAMERA_MODES = ['auto', 'named', 'follow'] as const
const VERDICTS: readonly EmbodimentVerdict[] = ['pass', 'fail', 'unknown']
const SEVERITIES: readonly ManifestSeverity[] = ['info', 'warn', 'fail', 'pass']

function fail(code: ManifestErrorCode, path: string, detail?: string): never {
  throw new ManifestValidationError(code, path, detail)
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail('invalid_type', path, 'expected an object')
  }
  return value as Record<string, unknown>
}

function list(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail('invalid_type', path, 'expected an array')
  return value
}

function hasControl(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (code < 32 || code === 127) return true
  }
  return false
}

function text(value: unknown, path: string, code: ManifestErrorCode = 'invalid_value'): string {
  if (typeof value !== 'string') fail('invalid_type', path, 'expected a string')
  if (value.length === 0) fail(code, path, 'expected a non-empty string')
  if (hasControl(value)) fail(code, path, 'control characters are not allowed')
  return value
}

function optionalText(
  source: Record<string, unknown>,
  key: string,
  path: string,
): string | undefined {
  const value = source[key]
  return value === undefined ? undefined : text(value, path)
}

function finiteNumber(value: unknown, path: string, minimum?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail('invalid_number', path)
  if (minimum !== undefined && value < minimum) fail('invalid_number', path, `below ${minimum}`)
  return value
}

function boolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') fail('invalid_type', path, 'expected a boolean')
  return value
}

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  code: ManifestErrorCode,
  path: string,
): T {
  const candidate = text(value, path)
  if (!(allowed as readonly string[]).includes(candidate)) fail(code, path)
  return candidate as T
}

function optionalOneOf<T extends string>(
  source: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
  path: string,
): T | undefined {
  return source[key] === undefined ? undefined : oneOf(source[key], allowed, 'invalid_value', path)
}

function safeId(value: unknown, path: string): string {
  const candidate = text(value, path)
  if (!SAFE_ID.test(candidate) || windowsAlias(candidate)) {
    fail('invalid_value', path, 'unsafe identifier')
  }
  return candidate
}

/** Workspace-relative POSIX artifact path confined to a controlled root. */
function controlledPath(value: unknown, path: string, scope: 'workspace' | 'embodiment'): string {
  const candidate = text(value, path, 'invalid_path')
  if (candidate.length > 1024) fail('invalid_path', path, 'path is too long')
  if (candidate.trim() !== candidate) fail('invalid_path', path, 'surrounding whitespace')
  if (candidate.includes('\\') || candidate.includes(':') || hasControl(candidate)) {
    fail('invalid_path', path, 'absolute, drive-scoped or ambiguous separators')
  }
  if (candidate.startsWith('/')) fail('invalid_path', path, 'absolute path')
  const segments = candidate.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    fail('invalid_path', path, 'empty or relative segment')
  }
  if (segments.some((segment) => windowsAlias(segment))) {
    fail('invalid_path', path, 'Windows reserved or trailing-dot segment')
  }
  if (!candidate.startsWith(CONTROLLED_ROOT)) fail('path_outside_controlled_root', path)
  if (scope === 'embodiment' && !candidate.startsWith(EMBODIMENT_ROOT)) {
    fail('path_outside_controlled_root', path)
  }
  return candidate
}

function parseCamera(value: unknown, path: string): Universal3DView['camera'] {
  if (value === undefined) return undefined
  const camera = record(value, path)
  const mode = oneOf(camera.mode, CAMERA_MODES, 'invalid_value', `${path}.mode`)
  const name = optionalText(camera, 'name', `${path}.name`)
  const followBody = optionalText(camera, 'followBody', `${path}.followBody`)
  if (mode === 'named' && name === undefined) fail('missing_field', `${path}.name`)
  if (mode === 'follow' && followBody === undefined) fail('missing_field', `${path}.followBody`)
  return {
    mode,
    ...(name === undefined ? {} : { name }),
    ...(followBody === undefined ? {} : { followBody }),
  }
}

function parseOverlays(value: unknown, path: string): OverlayKind[] {
  if (value === undefined) return []
  const overlays: OverlayKind[] = []
  for (const [index, entry] of list(value, path).entries()) {
    const overlay = oneOf(entry, OVERLAYS, 'invalid_value', `${path}[${index}]`)
    if (!overlays.includes(overlay)) overlays.push(overlay)
  }
  return overlays
}

function parseTrailTargets(value: unknown, path: string): string[] {
  if (value === undefined) return []
  return list(value, path).map((entry, index) => text(entry, `${path}[${index}]`))
}

function parseMediaItems(value: unknown, path: string, runId: string): RenderedMediaItem[] {
  const items = list(value, path)
  if (items.length === 0) fail('invalid_value', path, 'a media view needs at least one item')
  const runPrefix = `${EMBODIMENT_ROOT}runs/${runId}/`
  return items.map((entry, index) => {
    const item = record(entry, `${path}[${index}]`)
    const itemPath = controlledPath(item.path, `${path}[${index}].path`, 'embodiment')
    if (!itemPath.startsWith(runPrefix)) {
      fail('path_outside_controlled_root', `${path}[${index}].path`, 'media belongs to another run')
    }
    const label = text(item.label, `${path}[${index}].label`)
    const tStartS =
      item.tStartS === undefined
        ? undefined
        : finiteNumber(item.tStartS, `${path}[${index}].tStartS`, 0)
    const tEndS =
      item.tEndS === undefined ? undefined : finiteNumber(item.tEndS, `${path}[${index}].tEndS`, 0)
    if (tStartS !== undefined && tEndS !== undefined && tStartS > tEndS) {
      fail('invalid_value', `${path}[${index}].tStartS`, 'starts after it ends')
    }
    const camera = optionalText(item, 'camera', `${path}[${index}].camera`)
    return {
      path: itemPath,
      label,
      ...(tStartS === undefined ? {} : { tStartS }),
      ...(tEndS === undefined ? {} : { tEndS }),
      ...(camera === undefined ? {} : { camera }),
    }
  })
}

function parseSeries(value: unknown, path: string): TelemetrySeriesRef[] {
  const series = list(value, path)
  if (series.length === 0) fail('invalid_value', path, 'a chart needs at least one series')
  return series.map((entry, index) => {
    const item = record(entry, `${path}[${index}]`)
    const channel = text(item.channel, `${path}[${index}].channel`)
    const label = text(item.label, `${path}[${index}].label`)
    const unit = optionalText(item, 'unit', `${path}[${index}].unit`)
    const role = optionalOneOf(item, 'role', SERIES_ROLES, `${path}[${index}].role`)
    return {
      channel,
      label,
      ...(unit === undefined ? {} : { unit }),
      ...(role === undefined ? {} : { role }),
    }
  })
}

function parseCharts(value: unknown, path: string): TelemetryChart[] {
  const charts = list(value, path)
  if (charts.length === 0) fail('invalid_value', path, 'a telemetry view needs at least one chart')
  const ids = new Set<string>()
  return charts.map((entry, index) => {
    const chart = record(entry, `${path}[${index}]`)
    const id = safeId(chart.id, `${path}[${index}].id`)
    if (ids.has(id)) fail('duplicate_chart_id', `${path}[${index}].id`)
    ids.add(id)
    const type = oneOf(chart.type, CHART_TYPES, 'invalid_value', `${path}[${index}].type`)
    const xChannel = optionalText(chart, 'xChannel', `${path}[${index}].xChannel`)
    if (type === 'phase-plane' && xChannel === undefined) {
      fail('missing_field', `${path}[${index}].xChannel`)
    }
    const chartLabel = text(chart.title, `${path}[${index}].title`)
    const zeroLine =
      chart.zeroLine === undefined
        ? undefined
        : boolean(chart.zeroLine, `${path}[${index}].zeroLine`)
    return {
      id,
      title: chartLabel,
      type,
      series: parseSeries(chart.series, `${path}[${index}].series`),
      ...(xChannel === undefined ? {} : { xChannel }),
      ...(zeroLine === undefined ? {} : { zeroLine }),
    }
  })
}

function parseSummaryRows(
  value: unknown,
  path: string,
  runIds: readonly string[],
): IterationSummaryRow[] {
  const rows = list(value, path)
  if (rows.length === 0) fail('invalid_value', path, 'iteration history needs at least one row')
  const seen = new Set<string>()
  return rows.map((entry, index) => {
    const row = record(entry, `${path}[${index}]`)
    const rowRunId = safeId(row.runId, `${path}[${index}].runId`)
    if (!runIds.includes(rowRunId))
      fail('invalid_value', `${path}[${index}].runId`, 'run is not in runIds')
    if (seen.has(rowRunId))
      fail('invalid_value', `${path}[${index}].runId`, 'duplicate summary row')
    seen.add(rowRunId)
    return {
      runId: rowRunId,
      hypothesis: text(row.hypothesis, `${path}[${index}].hypothesis`),
      change: text(row.change, `${path}[${index}].change`),
      verdict: oneOf(row.verdict, VERDICTS, 'invalid_value', `${path}[${index}].verdict`),
      keyMetric: text(row.keyMetric, `${path}[${index}].keyMetric`),
    }
  })
}

interface ViewScopes {
  ids: Set<string>
  viewRunIds: Set<string>
}

function viewId(value: unknown, path: string, scopes: ViewScopes): string {
  const id = safeId(value, path)
  if (scopes.ids.has(id)) fail('duplicate_view_id', path)
  scopes.ids.add(id)
  return id
}

function viewRunId(value: unknown, path: string, scopes: ViewScopes): string {
  const runId = safeId(value, path)
  scopes.viewRunIds.add(runId)
  return runId
}

function optionalCompareRunId(
  source: Record<string, unknown>,
  path: string,
  own: string,
): string | undefined {
  if (source.compareRunId === undefined) return undefined
  const other = safeId(source.compareRunId, path)
  if (other === own) fail('invalid_value', path, 'compare run must differ from the view run')
  return other
}

function parseView(value: unknown, path: string, scopes: ViewScopes): ViewModule {
  const view = record(value, path)
  const kind = view.kind
  if (typeof kind !== 'string' || !(VIEW_KINDS as readonly string[]).includes(kind)) {
    fail('unknown_view_kind', `${path}.kind`)
  }

  if (kind === 'universal-3d') {
    const id = viewId(view.id, `${path}.id`, scopes)
    const runId = viewRunId(view.runId, `${path}.runId`, scopes)
    const parsed: Universal3DView = {
      kind,
      id,
      title: text(view.title, `${path}.title`),
      runId,
    }
    const compareRunId = optionalCompareRunId(view, `${path}.compareRunId`, runId)
    if (compareRunId !== undefined) {
      parsed.compareRunId = compareRunId
      scopes.viewRunIds.add(compareRunId)
    }
    const camera = parseCamera(view.camera, `${path}.camera`)
    if (camera !== undefined) parsed.camera = camera
    const overlays = parseOverlays(view.overlays, `${path}.overlays`)
    if (overlays.length > 0) parsed.overlays = overlays
    const trailTargets = parseTrailTargets(view.trailTargets, `${path}.trailTargets`)
    if (trailTargets.length > 0) parsed.trailTargets = trailTargets
    return parsed
  }

  if (kind === 'rendered-media') {
    const runId = viewRunId(view.runId, `${path}.runId`, scopes)
    return {
      kind,
      id: viewId(view.id, `${path}.id`, scopes),
      title: text(view.title, `${path}.title`),
      runId,
      mediaKind: oneOf(view.mediaKind, MEDIA_KINDS, 'invalid_value', `${path}.mediaKind`),
      items: parseMediaItems(view.items, `${path}.items`, runId),
    } satisfies RenderedMediaView
  }

  if (kind === 'telemetry-lab') {
    const runId = viewRunId(view.runId, `${path}.runId`, scopes)
    const parsed: TelemetryLabView = {
      kind,
      id: viewId(view.id, `${path}.id`, scopes),
      title: text(view.title, `${path}.title`),
      runId,
      charts: parseCharts(view.charts, `${path}.charts`),
    }
    const compareRunId = optionalCompareRunId(view, `${path}.compareRunId`, runId)
    if (compareRunId !== undefined) {
      parsed.compareRunId = compareRunId
      scopes.viewRunIds.add(compareRunId)
    }
    return parsed
  }

  if (kind === 'iteration-diff') {
    const runIds = list(view.runIds, `${path}.runIds`).map((entry, index) =>
      viewRunId(entry, `${path}.runIds[${index}]`, scopes),
    )
    if (runIds.length === 0) fail('invalid_value', `${path}.runIds`, 'needs at least one run')
    if (new Set(runIds).size !== runIds.length)
      fail('invalid_value', `${path}.runIds`, 'duplicate run')
    const parsed: IterationDiffView = {
      kind,
      id: viewId(view.id, `${path}.id`, scopes),
      title: text(view.title, `${path}.title`),
      runIds,
      summaryRows: parseSummaryRows(view.summaryRows, `${path}.summaryRows`, runIds),
    }
    return parsed
  }

  if (kind === 'cad-model') {
    const parsed: CadModelView = {
      kind,
      id: viewId(view.id, `${path}.id`, scopes),
      title: text(view.title, `${path}.title`),
      path: controlledPath(view.path, `${path}.path`, 'workspace'),
    }
    return parsed
  }

  const boundSource = view.boundRunIds === undefined ? [] : view.boundRunIds
  const boundRunIds = list(boundSource, `${path}.boundRunIds`).map((entry, index) =>
    viewRunId(entry, `${path}.boundRunIds[${index}]`, scopes),
  )
  if (new Set(boundRunIds).size !== boundRunIds.length) {
    fail('invalid_value', `${path}.boundRunIds`, 'duplicate run')
  }
  const parsed: CustomWebView = {
    kind: 'custom-web',
    id: viewId(view.id, `${path}.id`, scopes),
    title: text(view.title, `${path}.title`),
    entryHtmlPath: controlledPath(view.entryHtmlPath, `${path}.entryHtmlPath`, 'workspace'),
    ...(view.boundRunIds === undefined ? {} : { boundRunIds }),
  }
  return parsed
}

function parseBookmarks(value: unknown, path: string): ManifestBookmarkV1[] {
  if (value === undefined) return []
  return list(value, path).map((entry, index) => {
    const bookmark = record(entry, `${path}[${index}]`)
    const label = text(bookmark.label, `${path}[${index}].label`)
    const tS = finiteNumber(bookmark.tS, `${path}[${index}].tS`, 0)
    const severity = optionalOneOf(bookmark, 'severity', SEVERITIES, `${path}[${index}].severity`)
    const note = optionalText(bookmark, 'note', `${path}[${index}].note`)
    return {
      label,
      tS,
      ...(severity === undefined ? {} : { severity }),
      ...(note === undefined ? {} : { note }),
    }
  })
}

function receiptRunId(path: string, blueprint: string): string {
  if (!path.startsWith(EMBODIMENT_ROOT)) fail('path_outside_controlled_root', blueprint)
  const match = RECEIPT_PATTERN.exec(path)
  if (!match) fail('receipt_mismatch', blueprint, 'expected runs/<runId>/receipt.json')
  return match[1] as string
}

function parseTruthBadge(
  value: unknown,
  claimedViewRuns: ReadonlySet<string>,
  hasCustomViews: boolean,
): TruthBadgeV1 {
  const badge = record(value, 'truthBadge')
  const hasSimulatedEvidence = boolean(
    badge.hasSimulatedEvidence,
    'truthBadge.hasSimulatedEvidence',
  )
  const hasCustomArtifacts = boolean(badge.hasCustomArtifacts, 'truthBadge.hasCustomArtifacts')
  const verdict = optionalOneOf(badge, 'verdict', VERDICTS, 'truthBadge.verdict')
  const receiptPaths: string[] = []
  for (const [index, entry] of list(badge.receiptPaths, 'truthBadge.receiptPaths').entries()) {
    const path = controlledPath(entry, `truthBadge.receiptPaths[${index}]`, 'embodiment')
    const runId = receiptRunId(path, `truthBadge.receiptPaths[${index}]`)
    if (!claimedViewRuns.has(runId))
      fail('receipt_mismatch', `truthBadge.receiptPaths[${index}]`, 'run is not referenced')
    if (receiptPaths.includes(path))
      fail('receipt_mismatch', `truthBadge.receiptPaths[${index}]`, 'duplicate receipt')
    receiptPaths.push(path)
  }

  // The badge is derived, never asserted: a claimed simulated result must carry
  // one verified receipt per referenced run, and a custom page must declare itself.
  const hasReferencedRuns = claimedViewRuns.size > 0
  if (hasSimulatedEvidence !== hasReferencedRuns) {
    fail('forged_truth_badge', 'truthBadge.hasSimulatedEvidence')
  }
  if (hasCustomArtifacts !== hasCustomViews)
    fail('forged_truth_badge', 'truthBadge.hasCustomArtifacts')
  if (verdict !== undefined && !hasSimulatedEvidence)
    fail('forged_truth_badge', 'truthBadge.verdict')
  if (receiptPaths.length !== claimedViewRuns.size)
    fail('receipt_mismatch', 'truthBadge.receiptPaths')
  return {
    hasSimulatedEvidence,
    hasCustomArtifacts,
    ...(verdict === undefined ? {} : { verdict }),
    receiptPaths,
  }
}

export function parsePresentationManifest(value: unknown): PresentationManifestV1 {
  const root = record(value, 'manifest')
  const schema = text(root.schema, 'schema', 'invalid_value')
  if (schema !== MANIFEST_SCHEMA) fail('invalid_value', 'schema')

  const layout = root.layout
  if (typeof layout !== 'string' || !(LAYOUTS as readonly string[]).includes(layout)) {
    fail('unknown_layout', 'layout')
  }

  const previewId = safeId(root.previewId, 'previewId')
  const views = list(root.views, 'views')
  if (views.length === 0) fail('empty_views', 'views')
  const scopes: ViewScopes = { ids: new Set(), viewRunIds: new Set() }
  const parsedViews = views.map((view, index) => parseView(view, `views[${index}]`, scopes))

  const primaryViewId = safeId(root.primaryViewId, 'primaryViewId')
  if (!scopes.ids.has(primaryViewId)) fail('unknown_primary_view', 'primaryViewId')

  const primaryRunId =
    root.primaryRunId === undefined ? undefined : safeId(root.primaryRunId, 'primaryRunId')
  if (primaryRunId !== undefined && !scopes.viewRunIds.has(primaryRunId)) {
    fail('invalid_value', 'primaryRunId', 'run is not referenced by a view')
  }

  const title = text(root.title, 'title')
  const subtitle = optionalText(root, 'subtitle', 'subtitle')
  const domainTag = optionalText(root, 'domainTag', 'domainTag')
  const bookmarks = parseBookmarks(root.bookmarks, 'bookmarks')
  const truthBadge = parseTruthBadge(
    root.truthBadge,
    scopes.viewRunIds,
    parsedViews.some((view) => view.kind === 'custom-web'),
  )

  const manifest: PresentationManifestV1 = {
    schema: MANIFEST_SCHEMA,
    previewId,
    title,
    ...(subtitle === undefined ? {} : { subtitle }),
    ...(domainTag === undefined ? {} : { domainTag }),
    ...(primaryRunId === undefined ? {} : { primaryRunId }),
    layout: layout as ManifestLayoutV1,
    primaryViewId,
    views: parsedViews,
    ...(bookmarks.length === 0 ? {} : { bookmarks }),
    truthBadge,
  }
  return deepFreeze(manifest)
}

/** Parse untrusted JSON text; syntax errors become the same typed failure. */
export function parsePresentationManifestJson(source: string): PresentationManifestV1 {
  let payload: unknown
  try {
    payload = JSON.parse(source)
  } catch (error) {
    if (error instanceof SyntaxError) fail('invalid_json', 'manifest', error.message)
    throw error
  }
  return parsePresentationManifest(payload)
}

/** The view the stage must open first; `parsePresentationManifest` guarantees it exists. */
export function primaryViewOf(manifest: PresentationManifestV1): ViewModule {
  const view = manifest.views.find((entry) => entry.id === manifest.primaryViewId)
  if (view === undefined) throw new ManifestValidationError('unknown_primary_view', 'primaryViewId')
  return view
}

/** Unique referenced run ids in first-reference order, for seed preloading. */
export function manifestRunIds(manifest: PresentationManifestV1): string[] {
  const runs: string[] = []
  const keep = (runId: string): void => {
    if (!runs.includes(runId)) runs.push(runId)
  }
  for (const view of manifest.views) {
    if (view.kind === 'iteration-diff') view.runIds.forEach(keep)
    else if (
      view.kind === 'universal-3d' ||
      view.kind === 'rendered-media' ||
      view.kind === 'telemetry-lab'
    ) {
      keep(view.runId)
    }
    if ((view.kind === 'universal-3d' || view.kind === 'telemetry-lab') && view.compareRunId)
      keep(view.compareRunId)
    if (view.kind === 'custom-web' && view.boundRunIds) view.boundRunIds.forEach(keep)
  }
  return runs
}

const frozen = new WeakSet<object>()

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || frozen.has(value)) return value
  frozen.add(value)
  Object.freeze(value)
  for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry)
  return value
}
