import { targetReceiptOf, targetResultFactsOf, WINDOWS_TOOL_NAMES } from '../../tooling/classifiers/windows-mcp-classifier'
import type { ToolMessage } from './types'
import { legacyComputerObservation } from './computer-workflow-observation'

const TOOL_PREFIX = 'mcp__trylo-windows__'

const scopes = {
  desktop: '整个桌面', foreground_window: '前台窗口', window: '指定窗口',
  region: '屏幕区域', display: '指定显示器', displays: '指定显示器', app: '指定应用',
  exact_window: '指定窗口', application: '指定应用', virtual_desktop: '整个桌面',
}
const dispatches = {
  not_sent: '未发出', accepted: '已发出 · 执行器已受理',
  possible: '可能已发出', indeterminate: '投递未知',
}
const effects = {
  confirmed_success: '已确认生效', confirmed_no_effect: '已确认无效果',
  unknown_outcome: '结果未知', stale_target: '目标已失效', ambiguous_target: '目标不明确',
  unsupported: '不支持', permission_denied: '权限拒绝', refused: '已拒绝',
}
const channels = {
  semantic_background: '语义后台', uia_pattern: '语义后台', uia_invoke: '语义后台',
  'uia.invoke': '语义后台', 'uia.toggle': '语义后台', 'uia.selection_item': '语义后台', 'uia.value': '语义后台',
  'uia.select': '语义后台', 'uia.expand_collapse': '语义后台', 'uia.set_value': '语义后台', 'uia.scroll': '语义后台',
  uia_toggle: '语义后台', uia_selection_item: '语义后台', uia_value: '语义后台',
  win32_clipboard: '语义后台', create_process: '语义后台',
  foreground_input: '前台输入', send_input: '前台输入', send_keys: '前台输入',
  send_keys_or_clipboard: '前台输入',
  pixel_fallback: '像素兜底', raw_pixel: '像素兜底', desktop_crop: '像素兜底',
}
const warnings = {
  degraded: '观察或执行已降级', protected: '受保护内容已隐藏', partial_coverage: '仅覆盖部分目标',
  verification_missing: '缺少确认效果所需的验证证据',
}
const warningGroups = {
  capture_degraded: 'degraded', capture_unavailable: 'degraded', event_stream_resync_required: 'degraded',
  protected_content: 'protected', tree_truncated: 'partial_coverage',
}
const predicates = {
  'element.value_equals': '值回读匹配', 'element.selected_equals': '选择状态已验证',
  'element.toggle_state_changed': '切换状态已变化', 'element.expand_state_changed': '展开状态已变化',
  'element.exists_exists': '元素存在已验证', 'element.exists_gone': '元素消失已验证',
  'window.foreground_equals': '前台窗口已验证', 'window.title_matches': '窗口标题已匹配',
  'frame.frame_digest_frame_changed': '新画面变化已验证',
}
const takeovers = {
  safe_release: '用户已接管，按键和鼠标已释放', yielded: '控制权已交还用户',
  cancelled: '用户接管，动作已取消', verifying: '用户接管，保留只读验证',
}

type Dictionary = Readonly<Record<string, string>>
function own(labels: Dictionary, value: unknown): string | undefined {
  return typeof value === 'string' && Object.hasOwn(labels, value) ? labels[value] : undefined
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function safeLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const label = value.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 160)
  return label || undefined
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function sameWindow(left: Record<string, unknown> | undefined, right: Record<string, unknown> | undefined): boolean {
  if (!left || !right || !count(left.hwnd)) return false
  const fields = ['hwnd', 'desktop_session_id', 'producer_generation', 'window_generation']
  return fields.every(field => left[field] === right[field]) &&
    record(left.owner)?.pid === record(right.owner)?.pid &&
    record(left.owner)?.started_at_100ns === record(right.owner)?.started_at_100ns
}

export function computerToolOf(tool: string): string | undefined {
  if (!tool.startsWith(TOOL_PREFIX)) return undefined
  const name = tool.slice(TOOL_PREFIX.length)
  return WINDOWS_TOOL_NAMES.find(item => item.toLowerCase() === name.toLowerCase())
}

export function isComputerWorkflowTool(tool: string): boolean {
  return tool.startsWith(TOOL_PREFIX)
}

export function computerEvidenceOf(message: ToolMessage) {
  const tool = computerToolOf(message.tool) ?? '电脑工具'
  const privateOperation = ['Type', 'Clipboard', 'Ocr'].includes(tool)
  const observation = tool === 'Snapshot' || tool === 'Screenshot' || tool === 'DisplayInventory'
  const structured = message.outputContent?.flatMap(block => {
    if (block.type !== 'structured') return []
    const value = record(block.value)
    if (!value) return []
    if (value.schema_version === 2 && typeof value.action_id === 'string' && record(value.target_receipt)) return [value]
    if (typeof value.snapshot_id === 'string' && record(value.coverage)) return [value]
    return []
  }) ?? []
  const action = structured.find(value => typeof value.action_id === 'string')
  const observed = structured.find(value => typeof value.snapshot_id === 'string' && record(value.coverage))
  const textBlocks = message.outputContent?.flatMap(block => block.type === 'text' ? [block.text] : []) ?? []
  if (message.outputText) textBlocks.push(message.outputText)
  const legacyObservation = observation ? legacyComputerObservation(textBlocks) : undefined

  const factsBlock = observation || ['Ocr', 'Clipboard', '电脑工具'].includes(tool)
    ? undefined
    : textBlocks.map(text => /(?:^|\n)(trylo-target:\{[^\r\n]+\})\s*$/.exec(text)?.[1]).find(value => value !== undefined)
  const facts = targetResultFactsOf(factsBlock ? [{ type: 'text', text: factsBlock }] : undefined)
  const capture = observation
    ? textBlocks.map(text => /^Capture scope: (window|foreground_window)\r?\nWindow: ([^\r\n]*)\r?\nOutcome: [^\r\n]+\r?\nStatus: ([a-z_]+)/.exec(text)).find(value => value !== null)
    : undefined
  const warningFlags = new Set<string>()
  for (const value of [action, observed]) {
    for (const item of Array.isArray(value?.warnings) ? value.warnings : []) {
      const code = typeof item === 'string' ? item : record(item)?.code
      if (typeof code === 'string') {
        const group = own(warningGroups, code) ?? code
        if (Object.hasOwn(warnings, group)) warningFlags.add(group)
      }
    }
  }
  const coverage = record(observed?.coverage ?? action?.coverage)
  const frame = record(observed?.frame ?? action?.frame)
  const requestedWindows = count(coverage?.requested_windows)
  const observedWindows = count(coverage?.observed_windows)
  if (capture?.[3] === 'degraded' || coverage?.degraded === true ||
      ['degraded', 'black', 'occluded_fallback'].includes(String(frame?.status))) warningFlags.add('degraded')
  if (capture?.[3] === 'protected' || coverage?.protected === true ||
      frame?.status === 'protected' ||
      (Array.isArray(observed?.elements) && observed.elements.some(item =>
        record(item)?.protected === true || record(record(item)?.value)?.protected === true)) ||
      (Array.isArray(coverage?.protected_regions) && coverage.protected_regions.length)) warningFlags.add('protected')
  if (capture?.[3] === 'partial_coverage' || coverage?.partial_coverage === true || coverage?.uia_truncated === true ||
      coverage?.tree_truncated === true ||
      (requestedWindows !== undefined && observedWindows !== undefined && observedWindows < requestedWindows) ||
      (Array.isArray(coverage?.failed_window_handles) && coverage.failed_window_handles.length) ||
      (Array.isArray(coverage?.failed_windows) && coverage.failed_windows.length)) warningFlags.add('partial_coverage')

  const receipt = message.input ? targetReceiptOf(message.input) : null
  const suppliedTarget = record(action?.target_receipt)
  const observedWindow = record(frame?.source_window) ?? record(observed?.active_window)
  const observedDetail = Array.isArray(observed?.windows)
    ? observed.windows.map(record).find(window => sameWindow(record(window?.ref), observedWindow))
    : undefined
  const nativeWindow = facts?.window
  const hwnd = nativeWindow?.hwnd ?? count(suppliedTarget?.window_handle) ?? count(observedWindow?.hwnd) ?? receipt?.hwnd
  const pid = nativeWindow?.pid ?? count(suppliedTarget?.process_id) ??
    count(record(observedWindow?.owner)?.pid) ?? count(observedWindow?.pid) ?? receipt?.pid
  const visibleTitle = privateOperation || warningFlags.has('protected') ? undefined :
    safeLabel(nativeWindow?.title ?? observedDetail?.title ?? observedWindow?.title ?? (capture?.[2] !== '(unknown)' ? capture?.[2] : undefined))
  const foreground = facts?.foregroundDigest && nativeWindow
    ? facts.foregroundDigest === nativeWindow.digest ? '前台一致' : '前台已切走'
    : undefined
  const confirmedWindow = visibleTitle && nativeWindow
    ? [visibleTitle, `PID ${nativeWindow.pid}`, foreground].filter(Boolean).join(' · ')
    : visibleTitle
  const app = privateOperation || warningFlags.has('protected') ? undefined :
    safeLabel(observedWindow?.process_name ?? suppliedTarget?.process_name)
  const reportedScope = own(scopes, record(observed?.scope)?.kind ?? observed?.scope) ??
    own(scopes, capture?.[1]) ?? own(scopes, legacyObservation?.scope) ?? own(scopes, action?.observe_scope)
  const requestedScope = observation
    ? own(scopes, message.input?.scope) ?? (Array.isArray(message.input?.region) ? scopes.region :
      Array.isArray(message.input?.display) ? scopes.display : scopes.desktop)
    : undefined

  const verification = record(action?.verification)
  const evidence = verification && ['verifier', 'predicate', 'observed'].every(field => {
    const value = verification[field]
    return typeof value === 'string' && value.trim().length > 0
  })
  const revision = evidence ? count(verification.revision) : undefined
  const observedEvents = evidence && Array.isArray(verification.event_ids) ? verification.event_ids.length : undefined
  const missingVerification = action?.effect === 'confirmed_success' && !evidence
  if (missingVerification) warningFlags.add('verification_missing')
  const effect = missingVerification ? effects.unknown_outcome : own(effects, action?.effect ?? facts?.effect)
  const observedRevision = count(observed?.revision) ?? legacyObservation?.revision
  const observedElements = count(coverage?.emitted_elements) ?? legacyObservation?.elements
  const observationEvidence = (observed || legacyObservation) && [
    ...(observedRevision !== undefined ? [`观察版本 ${observedRevision}`] : []),
    ...(requestedWindows !== undefined && observedWindows !== undefined ? [`已观察 ${observedWindows}/${requestedWindows} 个窗口`] : []),
    ...(observedElements !== undefined ? [`${observedElements} 个元素`] : []),
  ].join(' · ')
  return {
    tool, observation, app: app ?? (pid ? `PID ${pid}` : undefined),
    window: confirmedWindow ?? (hwnd ? `HWND ${hwnd}${!nativeWindow && !suppliedTarget && !observedWindow ? '（请求目标）' : ''}` : undefined),
    targetDigest: nativeWindow?.digest ?? (!suppliedTarget && !observedWindow ? receipt?.digest : undefined),
    scope: reportedScope ?? (requestedScope ? `${requestedScope}（请求范围）` : undefined),
    channel: own(channels, action?.execution_channel ?? facts?.channel) ??
      (capture?.[3] === 'degraded' ? channels.pixel_fallback : undefined),
    dispatch: own(dispatches, action?.dispatch ?? facts?.dispatch),
    effect,
    verification: evidence
      ? [own(predicates, verification.predicate) ?? '已收到验证证据', ...(revision !== undefined ? [`观察版本 ${revision}`] : []),
        ...(observedEvents ? [`${observedEvents} 个相关事件`] : [])].join(' · ')
      : observationEvidence || (facts?.effect === 'confirmed_success' ? '运行时已确认效果，详细证据未随结果返回' : undefined),
    warnings: [...warningFlags].flatMap(code => own(warnings, code) ?? []),
    takeover: own(takeovers, facts?.takeover),
  }
}
