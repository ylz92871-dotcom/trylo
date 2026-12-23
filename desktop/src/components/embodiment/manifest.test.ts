import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ManifestValidationError,
  manifestRunIds,
  parsePresentationManifest,
  parsePresentationManifestJson,
  primaryViewOf,
} from './manifest'

/**
 * One corpus, two implementations: `contract_probe.py` extracts the same JSON
 * between these markers and asserts that `manifest.py` reaches the identical
 * accept/reject verdict and code. Keep the block strict JSON (no comments, no
 * template substitutions).
 */
/* CONTRACT-CORPUS-START */
const CONTRACT_CORPUS_JSON = String.raw`{
  "base": {
    "schema": "trylo-embodiment-preview/1",
    "previewId": "preview-legged-gait-01",
    "title": "四足步态越障：第 2 次改版通过",
    "subtitle": "2.5 s 侧向冲击后仍保持躯干离地",
    "domainTag": "四足步态",
    "primaryRunId": "run-0002",
    "layout": "tabs",
    "primaryViewId": "stage-3d",
    "views": [
      {
        "kind": "universal-3d",
        "id": "stage-3d",
        "title": "通用物理场景",
        "runId": "run-0002",
        "compareRunId": "run-0001",
        "camera": { "mode": "follow", "followBody": "torso" },
        "overlays": ["contacts", "trails"],
        "trailTargets": ["torso"]
      },
      {
        "kind": "rendered-media",
        "id": "filmstrip",
        "title": "离屏渲染关键帧",
        "runId": "run-0002",
        "mediaKind": "filmstrip",
        "items": [
          {
            "path": ".trylo/out/embodiment/runs/run-0002/media/gait_00.png",
            "label": "t=0.0 s",
            "tStartS": 0,
            "tEndS": 0
          }
        ]
      },
      {
        "kind": "telemetry-lab",
        "id": "telemetry",
        "title": "俯仰与足端相序",
        "runId": "run-0002",
        "compareRunId": "run-0001",
        "charts": [
          {
            "id": "pitch",
            "title": "躯干俯仰角",
            "type": "timeseries",
            "series": [{ "channel": "qpos.torso_pitch", "label": "pitch", "unit": "rad", "role": "measured" }],
            "zeroLine": true
          },
          {
            "id": "phase",
            "title": "倾角-角速度相平面",
            "type": "phase-plane",
            "series": [
              { "channel": "qpos.torso_pitch", "label": "angle", "unit": "rad" },
              { "channel": "qvel.torso_pitch", "label": "rate", "unit": "rad/s" }
            ],
            "xChannel": "qpos.torso_pitch"
          }
        ]
      },
      {
        "kind": "iteration-diff",
        "id": "iterations",
        "title": "两次改版谱系",
        "runIds": ["run-0001", "run-0002"],
        "summaryRows": [
          { "runId": "run-0001", "hypothesis": "前腿抬升不足", "change": "提高摆动相目标角", "verdict": "fail", "keyMetric": "越障高度 0.06 m" },
          { "runId": "run-0002", "hypothesis": "摆动相提前", "change": "相序提前 40 ms", "verdict": "pass", "keyMetric": "越障高度 0.11 m" }
        ]
      },
      {
        "kind": "cad-model",
        "id": "cad",
        "title": "足端零件",
        "path": ".trylo/out/embodiment/runs/run-0002/meshes/foot.stl"
      },
      {
        "kind": "custom-web",
        "id": "sandbox",
        "title": "控制器调参实验台",
        "entryHtmlPath": ".trylo/out/embodiment/previews/shared/tuner.html",
        "boundRunIds": ["run-0002"]
      }
    ],
    "bookmarks": [
      { "label": "侧向冲击注入", "tS": 2.5, "severity": "warn", "note": "15 N 持续 0.1 s" },
      { "label": "恢复直立", "tS": 5.2, "severity": "pass" }
    ],
    "truthBadge": {
      "hasSimulatedEvidence": true,
      "hasCustomArtifacts": true,
      "verdict": "pass",
      "receiptPaths": [
        ".trylo/out/embodiment/runs/run-0001/receipt.json",
        ".trylo/out/embodiment/runs/run-0002/receipt.json"
      ]
    }
  },
  "cases": [
    { "id": "accept-all-view-kinds", "expect": "accept" },
    {
      "id": "accept-cad-only",
      "set": {
        "views": [{ "kind": "cad-model", "id": "cad-only", "title": "零件", "path": ".trylo/out/embodiment/runs/run-0002/meshes/foot.stl" }],
        "primaryViewId": "cad-only",
        "truthBadge": { "hasSimulatedEvidence": false, "hasCustomArtifacts": false, "receiptPaths": [] }
      },
      "remove": ["primaryRunId"],
      "expect": "accept"
    },
    {
      "id": "accept-custom-only",
      "set": {
        "views": [{ "kind": "custom-web", "id": "sandbox-only", "title": "实验台", "entryHtmlPath": ".trylo/out/embodiment/previews/shared/tuner.html" }],
        "primaryViewId": "sandbox-only",
        "truthBadge": { "hasSimulatedEvidence": false, "hasCustomArtifacts": true, "receiptPaths": [] }
      },
      "remove": ["primaryRunId"],
      "expect": "accept"
    },
    {
      "id": "accept-forward-compatible-extras",
      "set": { "views[0].futureField": 1, "vendorExtension": { "note": "ignored" } },
      "expect": "accept"
    },
    { "id": "reject-missing-schema", "remove": ["schema"], "expect": "reject", "code": "invalid_type" },
    { "id": "reject-unknown-layout", "set": { "layout": "mosaic" }, "expect": "reject", "code": "unknown_layout" },
    { "id": "reject-unknown-view-kind", "set": { "views[5].kind": "hologram" }, "expect": "reject", "code": "unknown_view_kind" },
    { "id": "reject-empty-views", "set": { "views": [] }, "expect": "reject", "code": "empty_views" },
    { "id": "reject-duplicate-view-id", "set": { "views[1].id": "stage-3d" }, "expect": "reject", "code": "duplicate_view_id" },
    { "id": "reject-missing-primary-view", "set": { "primaryViewId": "nope" }, "expect": "reject", "code": "unknown_primary_view" },
    { "id": "reject-null-bookmark-time", "set": { "bookmarks[0].tS": null }, "expect": "reject", "code": "invalid_number" },
    { "id": "reject-parent-path", "set": { "views[1].items[0].path": "../escape.png" }, "expect": "reject", "code": "invalid_path" },
    { "id": "reject-absolute-path", "set": { "views[4].path": "C:/Windows/foot.stl" }, "expect": "reject", "code": "invalid_path" },
    {
      "id": "reject-media-from-other-run",
      "set": { "views[1].items[0].path": ".trylo/out/embodiment/runs/run-0001/media/gait_00.png" },
      "expect": "reject",
      "code": "path_outside_controlled_root"
    },
    {
      "id": "reject-forged-simulated",
      "set": { "truthBadge.hasSimulatedEvidence": false },
      "expect": "reject",
      "code": "forged_truth_badge"
    },
    {
      "id": "reject-forged-simulated-without-verdict",
      "set": { "truthBadge.hasSimulatedEvidence": false },
      "remove": ["truthBadge.verdict"],
      "expect": "reject",
      "code": "forged_truth_badge"
    },
    { "id": "reject-undeclared-custom", "set": { "truthBadge.hasCustomArtifacts": false }, "expect": "reject", "code": "forged_truth_badge" },
    {
      "id": "reject-verdict-without-evidence",
      "set": {
        "views": [{ "kind": "cad-model", "id": "cad-only", "title": "零件", "path": ".trylo/out/embodiment/runs/run-0002/meshes/foot.stl" }],
        "primaryViewId": "cad-only",
        "truthBadge": { "hasSimulatedEvidence": false, "hasCustomArtifacts": false, "verdict": "pass", "receiptPaths": [] }
      },
      "remove": ["primaryRunId"],
      "expect": "reject",
      "code": "forged_truth_badge"
    },
    { "id": "reject-receipt-missing-run", "remove": ["truthBadge.receiptPaths[1]"], "expect": "reject", "code": "receipt_mismatch" },
    { "id": "reject-named-camera-without-name", "set": { "views[0].camera": { "mode": "named" } }, "expect": "reject", "code": "missing_field" },
    { "id": "reject-phase-plane-without-x", "remove": ["views[2].charts[1].xChannel"], "expect": "reject", "code": "missing_field" },
    { "id": "reject-unknown-severity", "set": { "bookmarks[0].severity": "critical" }, "expect": "reject", "code": "invalid_value" },
    { "id": "reject-iteration-row-unknown-run", "set": { "views[3].summaryRows[0].runId": "run-9999" }, "expect": "reject", "code": "invalid_value" },
    { "id": "reject-duplicate-chart-id", "set": { "views[2].charts[1].id": "pitch" }, "expect": "reject", "code": "duplicate_chart_id" },
    { "id": "reject-null-subtitle", "set": { "subtitle": null }, "expect": "reject", "code": "invalid_type" },
    {
      "id": "reject-null-bound-runs",
      "set": { "views[5].boundRunIds": null },
      "expect": "reject",
      "code": "invalid_type"
    },
    { "id": "reject-null-bookmarks", "set": { "bookmarks": null }, "expect": "reject", "code": "invalid_type" },
    { "id": "reject-unsafe-preview-id", "set": { "previewId": "../evil" }, "expect": "reject", "code": "invalid_value" },
    { "id": "reject-primary-run-not-referenced", "set": { "primaryRunId": "run-9999" }, "expect": "reject", "code": "invalid_value" },
    { "id": "reject-empty-media-items", "set": { "views[1].items": [] }, "expect": "reject", "code": "invalid_value" },
    { "id": "reject-bad-run-id", "set": { "views[0].runId": "../run" }, "expect": "reject", "code": "invalid_value" },
    { "id": "reject-windows-reserved-run-id", "set": { "views[0].runId": "CON" }, "expect": "reject", "code": "invalid_value" },
    { "id": "reject-windows-reserved-preview-id", "set": { "previewId": "NUL" }, "expect": "reject", "code": "invalid_value" },
    {
      "id": "reject-windows-reserved-path-segment",
      "set": { "views[4].path": ".trylo/out/embodiment/CON/foot.stl" },
      "expect": "reject",
      "code": "invalid_path"
    },
    {
      "id": "reject-trailing-dot-path-segment",
      "set": { "views[4].path": ".trylo/out/embodiment/runs/run-0002/meshes/foot./foot.stl" },
      "expect": "reject",
      "code": "invalid_path"
    }
  ]
}`
/* CONTRACT-CORPUS-END */

interface CorpusCase {
  id: string
  expect: 'accept' | 'reject'
  code?: string
  set?: Record<string, unknown>
  remove?: string[]
}

interface Corpus {
  base: Record<string, unknown>
  cases: CorpusCase[]
}

const CORPUS = JSON.parse(CONTRACT_CORPUS_JSON) as Corpus

function tokens(path: string): Array<string | number> {
  const parts: Array<string | number> = []
  const pattern = /([^.[\]]+)|\[(\d+)\]/g
  let match = pattern.exec(path)
  while (match !== null) {
    parts.push(match[2] === undefined ? String(match[1]) : Number(match[2]))
    match = pattern.exec(path)
  }
  return parts
}

function child(node: unknown, key: string | number): unknown {
  return typeof key === 'number' ? (node as unknown[])[key] : (node as Record<string, unknown>)[key]
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function setAt(root: unknown, path: string, value: unknown): void {
  const parts = tokens(path)
  const last = parts.pop()
  if (last === undefined) throw new Error(`empty patch path: ${path}`)
  let parent = root
  for (const part of parts) parent = child(parent, part)
  if (typeof last === 'number') (parent as unknown[])[last] = value
  else (parent as Record<string, unknown>)[last] = value
}

function removeAt(root: unknown, path: string): void {
  const parts = tokens(path)
  const last = parts.pop()
  if (last === undefined) throw new Error(`empty patch path: ${path}`)
  let parent = root
  for (const part of parts) parent = child(parent, part)
  if (typeof last === 'number') (parent as unknown[]).splice(last, 1)
  else delete (parent as Record<string, unknown>)[last]
}

function applyCase(entry: CorpusCase): unknown {
  const manifest = clone(CORPUS.base)
  for (const [path, value] of Object.entries(entry.set ?? {})) setAt(manifest, path, clone(value))
  for (const path of entry.remove ?? []) removeAt(manifest, path)
  return manifest
}

function rejectionCode(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (error instanceof ManifestValidationError) return error.code
    throw error
  }
  throw new Error('expected a ManifestValidationError')
}

describe('PresentationManifest v1 contract corpus', () => {
  it.each(CORPUS.cases.map((entry) => [entry.id, entry] as const))('%s', (_id, entry) => {
    const payload = applyCase(entry)
    if (entry.expect === 'accept') {
      expect(() => parsePresentationManifest(payload)).not.toThrow()
      return
    }
    expect(rejectionCode(() => parsePresentationManifest(payload))).toBe(entry.code)
  })

  it('keeps the manifest immutable after parsing', () => {
    const manifest = parsePresentationManifest(clone(CORPUS.base))
    expect(Object.isFrozen(manifest)).toBe(true)
    expect(Object.isFrozen(manifest.views)).toBe(true)
    expect(() => {
      const mutable = manifest as { title: string }
      mutable.title = 'changed'
    }).toThrow(TypeError)
  })

  it('resolves the primary view and run order from data', () => {
    const manifest = parsePresentationManifest(clone(CORPUS.base))
    expect(primaryViewOf(manifest).id).toBe('stage-3d')
    expect(primaryViewOf(manifest).kind).toBe('universal-3d')
    expect(manifestRunIds(manifest)).toEqual(['run-0002', 'run-0001'])
  })

  it('rejects NaN rather than coercing it', () => {
    const payload = applyCase({ id: 'nan', expect: 'reject' })
    setAt(payload, 'bookmarks[0].tS', Number.NaN)
    expect(rejectionCode(() => parsePresentationManifest(payload))).toBe('invalid_number')
  })

  it('reports invalid JSON as a typed failure', () => {
    expect(rejectionCode(() => parsePresentationManifestJson('{'))).toBe('invalid_json')
    expect(() => parsePresentationManifestJson('null')).toThrow(ManifestValidationError)
  })

  it('keeps zero task-specific fields in the shared contract', () => {
    const banned = [
      'block_mm',
      'tray_inner_mm',
      'finger_offsets_mm',
      'BAR_Z_MM',
      'links_mm',
      'bar_mm',
    ]
    const files = [
      resolve(process.cwd(), 'src/components/embodiment/types.ts'),
      resolve(process.cwd(), 'src/components/embodiment/manifest.ts'),
      resolve(process.cwd(), 'src/components/embodiment/replay-loader.ts'),
      resolve(process.cwd(), '../desktop-services/toolchain/embodiment/manifest.py'),
    ]
    for (const file of files) {
      const source = readFileSync(file, 'utf8')
      for (const token of banned) expect(source).not.toContain(token)
    }
  })
})
