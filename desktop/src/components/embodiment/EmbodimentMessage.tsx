/**
 * Compact, traceable transcript card for one published embodiment preview.
 *
 * The card projects a finished `embodiment_publish_preview` row. It never runs
 * a simulation, never reads an artifact and never rewrites the recorded row:
 * opening the preview hands a read-only seed to the shared rail, where the
 * published manifest and its receipts are loaded on demand. History therefore
 * stays history — a click cannot start a recompute.
 *
 * Truth comes from the publish receipt (the host locked the badge while
 * verifying the receipts), not from the manifest the model proposed: a hand
 * written page can never be shown as a physical measurement.
 */
import { useContext, useMemo } from 'react'
import {
  Activity,
  Box,
  Boxes,
  Film,
  GitCompareArrows,
  Globe,
  PanelRightOpen,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestionMark,
  type LucideIcon,
} from 'lucide-react'
import { PhysicalPreviewContext } from '../physical-design/physical-preview'
import { WorkspaceNavigationContext } from '../app-shell/WorkspaceNavigationContext'
import { parsePresentationManifest } from './manifest'
import type { ChatMessage, ToolMessage } from '../chat/types'
import type {
  EmbodimentSeed,
  EmbodimentVerdict,
  PresentationManifestV1,
  TruthBadgeV1,
  ViewKind,
} from './types'

const PUBLISH_TOOL = 'mcp__trylo-embodiment__embodiment_publish_preview'
const RECEIPT_SCHEMA = 'trylo-embodiment-preview-receipt/1'
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const PREVIEW_PATH = /^\.trylo\/out\/embodiment\/previews\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\.json$/
const RECEIPT_PATH = /^\.trylo\/out\/embodiment\/runs\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/receipt\.json$/
const SHA256 = /^[0-9a-f]{64}$/
const VERDICTS: readonly EmbodimentVerdict[] = ['pass', 'fail', 'unknown']

const KIND_META: Record<ViewKind, { readonly label: string; readonly Icon: LucideIcon }> = {
  'universal-3d': { label: '通用三维', Icon: Boxes },
  'rendered-media': { label: '引擎渲染', Icon: Film },
  'telemetry-lab': { label: '遥测', Icon: Activity },
  'iteration-diff': { label: '迭代谱系', Icon: GitCompareArrows },
  'cad-model': { label: 'CAD 资产', Icon: Box },
  'custom-web': { label: '自定义页面', Icon: Globe },
}

const VERDICT_LABEL: Record<EmbodimentVerdict, string> = {
  pass: '通过',
  fail: '未通过',
  unknown: '无法判定',
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Exact tool identity. The provider may wrap a discovered tool in
 * `mcp_call_tool`, so the wrapper is unwrapped only when it carries nothing
 * else; a suffix or a printed summary never identifies a publish call.
 */
function publishCall(tool: string, input?: ToolMessage['input']) {
  if (tool === 'mcp_call_tool') {
    if (
      !input ||
      !record(input.arguments) ||
      typeof input.name !== 'string' ||
      Object.keys(input).some((key) => key !== 'name' && key !== 'arguments')
    )
      return
    tool = input.name
    input = input.arguments
  }
  if (tool !== PUBLISH_TOOL) return
  if (!input || Object.keys(input).some((key) => key !== 'manifest' && key !== 'write')) return
  return input
}

interface PublishReceipt {
  readonly previewId: string
  readonly path: string
  readonly title: string
  readonly primaryViewId: string
  readonly iterations: number
  readonly previewSha256: string
  readonly truthBadge: TruthBadgeV1
}

export interface EmbodimentCard {
  readonly manifest: PresentationManifestV1
  readonly badge: TruthBadgeV1
  readonly primaryKind: ViewKind
  readonly iterations: number
}

function parseBadge(value: unknown): TruthBadgeV1 | undefined {
  if (!record(value)) return
  if (typeof value.hasSimulatedEvidence !== 'boolean') return
  if (typeof value.hasCustomArtifacts !== 'boolean') return
  if (value.verdict !== undefined && !VERDICTS.includes(value.verdict as EmbodimentVerdict)) return
  if (!Array.isArray(value.receiptPaths)) return
  const receiptPaths: string[] = []
  for (const entry of value.receiptPaths) {
    if (typeof entry !== 'string' || !RECEIPT_PATH.test(entry)) return
    if (receiptPaths.includes(entry)) return
    receiptPaths.push(entry)
  }
  return {
    hasSimulatedEvidence: value.hasSimulatedEvidence,
    hasCustomArtifacts: value.hasCustomArtifacts,
    ...(value.verdict === undefined ? {} : { verdict: value.verdict as EmbodimentVerdict }),
    receiptPaths,
  }
}

// The receipt is what the host sealed after verifying every referenced run.
// Anything that disagrees with its own identity or the proposed manifest is
// not this preview and must keep the row on the raw path.
function parseReceipt(value: unknown, manifest: PresentationManifestV1): PublishReceipt | undefined {
  if (!record(value) || value.schema !== RECEIPT_SCHEMA) return
  if (typeof value.previewId !== 'string' || value.previewId !== manifest.previewId) return
  if (typeof value.path !== 'string') return
  const match = PREVIEW_PATH.exec(value.path)
  if (!match || match[1] !== value.previewId) return
  if (typeof value.title !== 'string' || value.title.length === 0) return
  if (typeof value.primaryViewId !== 'string' || !SAFE_ID.test(value.primaryViewId)) return
  if (!manifest.views.some((view) => view.id === value.primaryViewId)) return
  if (typeof value.iterations !== 'number' || !Number.isInteger(value.iterations) || value.iterations < 0) return
  if (typeof value.previewSha256 !== 'string' || !SHA256.test(value.previewSha256)) return
  const badge = parseBadge(value.truthBadge)
  if (badge === undefined) return
  return {
    previewId: value.previewId,
    path: value.path,
    title: value.title,
    primaryViewId: value.primaryViewId,
    iterations: value.iterations,
    previewSha256: value.previewSha256,
    truthBadge: badge,
  }
}

function sameReceipt(left: PublishReceipt, right: PublishReceipt): boolean {
  return left.previewId === right.previewId && left.path === right.path &&
    left.previewSha256 === right.previewSha256 &&
    left.primaryViewId === right.primaryViewId &&
    JSON.stringify(left.truthBadge) === JSON.stringify(right.truthBadge)
}

/**
 * Every receipt copy the row carries. Text and structured copies may serialise
 * their keys differently; a partial JSON copy is not a receipt at all.
 */
function receiptCandidates(message: ToolMessage): unknown[] | undefined {
  const texts: string[] = []
  const found: unknown[] = []
  if (message.outputText !== undefined) {
    if (typeof message.outputText !== 'string') return
    if (message.outputText.trim()) texts.push(message.outputText)
  }
  for (const block of message.outputContent ?? []) {
    if (block.type === 'text' && block.text.trim()) texts.push(block.text)
    if (block.type === 'structured' && record(block.value)) found.push(block.value)
  }
  for (const text of texts) {
    try {
      found.push(JSON.parse(text))
    } catch {
      return
    }
  }
  return found
}

/** Read one finished publish row; anything unreadable leaves the raw row. */
export function readEmbodimentCard(message: ToolMessage): EmbodimentCard | undefined {
  if (message.status !== 'done' || message.outputError || message.truncated) return
  const args = publishCall(message.tool, message.input)
  if (!args) return undefined
  let manifest: PresentationManifestV1
  try {
    manifest = parsePresentationManifest(args.manifest)
  } catch {
    return undefined
  }
  const candidates = receiptCandidates(message)
  if (candidates === undefined || candidates.length === 0) return undefined
  const receipts: PublishReceipt[] = []
  for (const candidate of candidates) {
    const receipt = parseReceipt(candidate, manifest)
    if (receipt === undefined) return undefined
    receipts.push(receipt)
  }
  const [first, ...rest] = receipts
  if (first === undefined || rest.some((receipt) => !sameReceipt(first, receipt))) return undefined
  const primary = manifest.views.find((view) => view.id === first.primaryViewId)
  if (primary === undefined) return undefined
  return {
    manifest,
    badge: first.truthBadge,
    primaryKind: primary.kind,
    iterations: first.iterations,
  }
}

/**
 * Select the rows this card owns. Only the exact publish identity qualifies,
 * and a repeated row id keeps its latest copy so a streamed update or a
 * collapsed-history replay cannot stack two cards.
 */
export function embodimentMessages(entries: readonly ChatMessage[]): ToolMessage[] {
  const found: ToolMessage[] = []
  const indexById = new Map<string, number>()
  for (const entry of entries) {
    if (entry.kind !== 'tool' || !publishCall(entry.tool, entry.input)) continue
    const existing = indexById.get(entry.id)
    if (existing === undefined) {
      indexById.set(entry.id, found.length)
      found.push(entry)
    } else {
      found[existing] = entry
    }
  }
  return found
}

export function EmbodimentMessage({ message }: { message: ToolMessage }) {
  const card = useMemo(() => readEmbodimentCard(message), [message])
  const open = useContext(PhysicalPreviewContext)
  const navigation = useContext(WorkspaceNavigationContext)
  const workspaceRoot = navigation?.workspaces.find(
    (workspace) => workspace.id === navigation.currentWorkspaceId,
  )?.root ?? null
  // One seed per card: a repeated click on the same preview keeps its live
  // panel, and the manifest keeps the badge the host locked, not the claim.
  const seed = useMemo<EmbodimentSeed | null>(() => {
    if (card === undefined || workspaceRoot === null) return null
    const { manifest, badge } = card
    const previewId = manifest.previewId
    return {
      schema: 'trylo-embodiment-seed/1',
      previewId,
      workspaceRoot,
      manifestPath: `.trylo/out/embodiment/previews/${previewId}.json`,
      manifest: { ...manifest, truthBadge: badge },
    }
  }, [card, workspaceRoot])
  if (card === undefined) return null
  const { manifest, badge, primaryKind, iterations } = card
  const primary = KIND_META[primaryKind]
  const PrimaryIcon = primary.Icon
  const verdict = badge.verdict === undefined ? null : VERDICT_LABEL[badge.verdict]
  const canOpen = open !== null && seed !== null

  return (
    <section className="physical-chat embodiment-chat" aria-label="仿真预览结果">
      <div className="physical-chat__title">
        <strong>{manifest.title}</strong>
        <span>{manifest.domainTag ?? '通用具身'}</span>
      </div>
      <div className="physical-chat__actions">
        {badge.hasSimulatedEvidence ? (
          <span data-tone={badge.verdict ?? 'unknown'}>
            <ShieldCheck size={14} aria-hidden />物理实测
          </span>
        ) : (
          <span data-tone="none">
            <ShieldQuestionMark size={14} aria-hidden />无物理实测证据
          </span>
        )}
        {badge.hasCustomArtifacts && (
          <span data-tone="custom">
            <ShieldAlert size={14} aria-hidden />自定义交互
          </span>
        )}
        {verdict !== null && <span data-tone={badge.verdict}>判定 · {verdict}</span>}
        <span>{iterations} 轮迭代</span>
        <span title={primary.label}>
          <PrimaryIcon size={14} aria-hidden />{primary.label}
        </span>
      </div>
      <div className="physical-chat__actions">
        <button
          className="physical-launch"
          type="button"
          disabled={!canOpen}
          title={canOpen ? undefined : '当前窗口没有可用的预览栏或工作区'}
          onClick={() => { if (open !== null && seed !== null) open({ embodiment: seed }) }}
        >
          <PanelRightOpen size={15} aria-hidden />
          打开仿真预览
        </button>
      </div>
    </section>
  )
}
