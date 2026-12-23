// Shared policy for the pinned Playwright and Chrome DevTools MCP surfaces.
import type { ApprovalPreview } from '../../approval/approval-preview';
import { inputDigestOf, stableStringifyInput } from '../input-digest';
import { canonicalizeCwd } from '../runtime-fingerprint';
import type { PackageRiskClassifier, SafeAudit, ToolRiskContext, ToolRiskDecision } from '../tool-risk-classifier';
import {
  analyzeWorkspacePageUrl, BROWSER_WORKSPACE_FILE_SCOPE_MESSAGE, INVALID_BROWSER_NAVIGATION_URL_MESSAGE,
} from '../workspace-local-page';

export const BROWSER_LEASE_TTL_MS = 5 * 60 * 1000;
const MAX_INPUT_JSON_LENGTH = 256 * 1024;
const hasControlChars = (value: string) => /[\u0000-\u001f\u007f]/.test(value);
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export interface BrowserLeaseGrant {
  /** Discriminates the grant kind inside the shared registry plumbing. */
  readonly kind: 'browser-origin';
  /** Parsed origin, `scheme://host[:port]` — never a URL with a path. */
  readonly origin: string;
  readonly actionClass: 'navigate';
  readonly conversationId: string;
  readonly ttlMs: number;
}

const LEASE_LIMIT = 256;

/**
 * In-memory lease store. Deliberately part of the classifier instance:
 * classification stays synchronous (no I/O, no clock — `at` is injected),
 * and the state only ever EXPANDS auto-allow for an origin a human already
 * approved, TTL-bounded. The model has no path that creates a lease; only
 * a user approval through the permission registry does.
 */
export class BrowserOriginLeases {
  private readonly entries = new Map<string, number>();

  /** Record a user-approved lease. A re-approval resets the TTL — that is
   *  a fresh human decision, not the model expanding a lease. */
  grant(grant: BrowserLeaseGrant, at: number = Date.now()): void {
    this.prune(at);
    this.entries.set(leaseKey(grant), at + Math.max(0, grant.ttlMs));
    if (this.entries.size > LEASE_LIMIT) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
  }

  /** True when a live lease covers `origin` in this conversation. */
  active(origin: string, conversationId: string, at: number): boolean {
    const key = leaseKey({ conversationId, origin });
    const expiresAt = this.entries.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt <= at) {
      this.entries.delete(key);
      return false;
    }
    return true;
  }

  /** JSON array keys keep conversation identifiers isolated during revocation. */
  revokeConversation(conversationId: string): void {
    const prefix = JSON.stringify([conversationId]).slice(0, -1) + ',';
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }

  /** Drop ALL origin leases immediately — the global emergency-stop path. */
  revokeAll(): void {
    this.entries.clear();
  }

  private prune(at: number): void {
    for (const [key, expiresAt] of this.entries) {
      if (expiresAt <= at) this.entries.delete(key);
    }
  }
}

function leaseKey(grant: Pick<BrowserLeaseGrant, 'origin' | 'conversationId'>): string {
  return JSON.stringify([grant.conversationId, grant.origin]);
}

export const INVALID_NAVIGATION_ARGUMENT_MESSAGE =
  '导航地址参数无效：请提供完整的 http(s) URL，例如 http://localhost:3000/index.html。本工具不会按当前页面补全相对地址；本次调用未执行，请修正 url 后重试。';

export function parseBrowserOrigin(raw: unknown): { kind: 'ok'; origin: string }
  | { kind: 'invalid'; reasonCode: string; failureCode?: 'invalid_arguments' } {
  const invalidArguments = { kind: 'invalid', reasonCode: 'invalid_navigation_argument', failureCode: 'invalid_arguments' } as const;
  if (typeof raw !== 'string' || raw.trim() === '') return invalidArguments;
  const value = raw.trim();
  // A host:port is an incomplete address, rather than an unknown URI scheme.
  const hostWithPort = /^(?:localhost|(?:[a-z0-9-]+\.)+[a-z0-9-]+):\d+(?:[/?#].*)?$/i.test(value);
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(value)?.[1]?.toLowerCase();
  if (scheme && scheme !== 'http' && scheme !== 'https' && !hostWithPort) {
    return { kind: 'invalid', reasonCode: 'invalid_url' };
  }
  const authority = /^https?:\/\/([^/\\?#]+)/i.exec(value)?.[1];
  if (hostWithPort || hasControlChars(raw) || value.includes('\\') || !authority) return invalidArguments;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return invalidArguments;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { kind: 'invalid', reasonCode: 'invalid_url' };
  }
  if (!parsed.hostname) return invalidArguments;
  if (authority.includes('@') || parsed.username || parsed.password) {
    return { kind: 'invalid', reasonCode: 'url_with_credentials' };
  }
  return { kind: 'ok', origin: parsed.origin };
}

type Action = 'read' | 'navigate' | 'history' | 'tabs' | 'close' | 'interact' | 'evaluate' | 'heavy';
export interface BrowserTool {
  readonly action: Action;
  readonly upload?: string;
  readonly outputs?: readonly string[];
  readonly scriptField?: string;
  readonly relativeOutput?: boolean;
  readonly label?: string;
}
interface BrowserSurface {
  readonly id: string;
  readonly serverName: string;
  readonly title: string;
  readonly tools: Readonly<Record<string, BrowserTool>>;
  readonly reasonCodes?: Readonly<Record<string, string>>;
}
interface BrowserPolicyOptions {
  readonly leases?: BrowserOriginLeases | null;
  readonly blockedOrigins?: readonly string[];
  readonly allowedOrigins?: readonly string[];
}

const DENY_MESSAGES: Readonly<Record<string, string>> = {
  unknown_tool: 'Denied: this tool is outside the pinned browser tool set.',
  malformed_input: 'Denied: send the browser tool its documented fields.',
  invalid_url: INVALID_BROWSER_NAVIGATION_URL_MESSAGE,
  invalid_navigation_argument: INVALID_NAVIGATION_ARGUMENT_MESSAGE,
  url_with_credentials: 'Denied: URLs carrying embedded credentials are not allowed.',
  origin_blocked: 'Denied: this origin is on the package blocked list.',
  non_public_origin: 'Denied: browser navigation to private or reserved addresses requires an explicitly configured loopback origin.',
  invalid_path: 'Denied: the browser file path is invalid.',
  unc_path: 'Denied: UNC paths are not allowed in browser tool input.',
  device_path: 'Denied: device-namespace paths are not allowed in browser tool input.',
  drive_relative_path: 'Denied: use a full workspace path instead of a drive-relative path.',
  reserved_device_name: 'Denied: the path uses a reserved Windows device name.',
  dotdot_segment: "Denied: '..' segments are not allowed in browser file paths.",
  absolute_output_filename: 'Denied: filename must be relative to the workspace.',
  path_outside_workspace: BROWSER_WORKSPACE_FILE_SCOPE_MESSAGE,
  interaction_denied_read_only: 'Denied: browser interactions are unavailable in a read-only conversation.',
  code_denied_read_only: 'Denied: browser code evaluation is unavailable in a read-only conversation.',
  file_write_denied_read_only: 'Denied: saving browser results is unavailable in a read-only conversation.',
};

function canonicalOrigin(origin: string): string {
  const url = new URL(origin);
  url.hostname = url.hostname.replace(/\.$/, '');
  return url.origin;
}

function matchesOrigin(origins: readonly string[], origin: string): boolean {
  return origins.some(raw => {
    const parsed = parseBrowserOrigin(raw);
    return parsed.kind === 'ok' && canonicalOrigin(parsed.origin) === origin;
  });
}

function nonPublicHost(host: string): boolean {
  if (host.startsWith('[')) {
    // IPv6 mapped/translated addresses and local scopes fall outside global
    // unicast. Transition ranges may encapsulate a private IPv4 peer.
    const [first, second] = host.slice(1, -1).split(':');
    return !/^\[[23][\da-f]{3}:/i.test(host) || first === '2002' || first === '3fff'
      || first === '2001' && (Number.parseInt(second || '0', 16) < 0x200 || second === 'db8');
  }
  if (/^(?:\d+\.){3}\d+$/.test(host)) {
    const [a = 0, b = 0, c = 0] = host.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224
      || a === 100 && b >= 64 && b <= 127 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31
      || a === 192 && (b === 168 || b === 0 && (c === 0 || c === 2) || b === 88 && c === 99)
      || a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)
      || a === 203 && b === 0 && c === 113;
  }
  return !host.includes('.') || /\.(?:localhost|local|internal|lan|home|corp|onion|invalid|home\.arpa)$/.test(host);
}

function explicitLoopback(raw: unknown, origin: string): boolean {
  const parsed = parseBrowserOrigin(raw);
  if (parsed.kind !== 'ok' || canonicalOrigin(parsed.origin) !== origin) return false;
  const expected = new URL(origin);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(expected.hostname)) return false;
  const authority = /^https?:\/\/([^/?#\\]*)/i.exec(String(raw).trim())?.[1]?.toLowerCase();
  const defaultPort = expected.protocol === 'https:' ? '443' : '80';
  return authority === expected.host || !expected.port && authority === `${expected.hostname}:${defaultPort}`;
}

function navigation(input: Readonly<Record<string, unknown>>, root: string, options: BrowserPolicyOptions) {
  const local = analyzeWorkspacePageUrl(input.url, root);
  if (local.kind === 'invalid') return { problem: local.reasonCode, failureCode: local.failureCode };
  if (local.kind === 'local') return { localPage: local.display };
  const parsed = parseBrowserOrigin(input.url);
  if (parsed.kind === 'invalid') return { problem: parsed.reasonCode, failureCode: parsed.failureCode };

  const origin = canonicalOrigin(parsed.origin);
  const hostname = new URL(origin).hostname;
  const allowed = options.allowedOrigins ?? [];
  const onAllowlist = matchesOrigin(allowed, origin);
  if (matchesOrigin(options.blockedOrigins ?? [], origin)) return { problem: 'origin_blocked' };
  if (nonPublicHost(hostname)) {
    // Require the original spelling and the configured origin to match for
    // explicit local development. URL normalization alone can hide aliases.
    const exactLoopback = explicitLoopback(input.url, origin) && allowed.some(value => explicitLoopback(value, origin));
    if (!exactLoopback) return { problem: 'non_public_origin' };
  }
  const sensitiveSite = /(?:^|\.)(?:accounts?|login|auth|sso|payments?|banking)\./i.test(hostname);
  return { origin, sensitiveSite, outsideAllowlist: allowed.length > 0 && !onAllowlist };
}

function pathProblem(value: unknown, root: string, relativeOutput: boolean): string | undefined {
  if (typeof value !== 'string') return 'malformed_input';
  if (!value.trim() || hasControlChars(value)) return 'invalid_path';

  const normalized = value.replace(/\\/g, '/');
  if (/^\/\/[.?]\//.test(normalized)) return 'device_path';
  if (normalized.startsWith('//')) return 'unc_path';
  if (/^[a-z]:(?!\/)/i.test(normalized)) return 'drive_relative_path';
  const absolute = /^(?:[a-z]:)?\//i.test(normalized);
  if (relativeOutput && absolute) return 'absolute_output_filename';

  const segments = normalized.replace(/^[a-z]:/i, '').split('/').filter(Boolean);
  if (segments.some(segment => segment.trimEnd() === '..')) return 'dotdot_segment';
  if (segments.some(segment => /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment.trimEnd()))) return 'reserved_device_name';
  if (segments.some(segment => segment.includes(':'))) return 'invalid_path';
  const key = (path: string) => /^[a-z]:/i.test(root) ? path.toLowerCase() : path;
  const full = canonicalizeCwd(normalized.replace(/(^|\/)\.(?=\/)/g, '$1').replace(/\/{2,}/g, '/'));
  const prefix = root.endsWith('/') ? root : root + '/';
  if (!root || absolute && !key(full).startsWith(key(prefix))) return 'path_outside_workspace';
  return undefined;
}

const descriptionFields = ['element', 'startElement', 'endElement', 'target', 'startTarget', 'endTarget', 'name', 'label'];
const dangerousTarget = /\b(?:submit|send|publish|delete|remove|purchase|pay(?:ment)?|checkout|login|sign[ -]?in|permission|password|authorize)\b|提交|发送|发布|删除|支付|购买|登录|授权|密码/i;
const credentialValue = /\b(?:password|credentials?|api[ -]?key|token|bearer)\b|密码|口令/i;
const safeText = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && !hasControlChars(value);
const listOf = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

function browserAction(tool: BrowserTool, input: Readonly<Record<string, unknown>>): Action | 'blank' | 'invalid' {
  if (tool.action === 'tabs') {
    const action = typeof input.action === 'string' ? input.action.trim() : '';
    if (action === 'select' || action === 'list') return 'read';
    if (action === 'close') return 'close';
    if (action === 'new') return input.url == null ? 'blank' : 'navigate';
    return 'invalid';
  }
  if (tool.action === 'history' && !['back', 'forward', 'reload'].includes(String(input.type))) return 'navigate';
  return tool.action;
}

function sensitiveInteraction(input: Readonly<Record<string, unknown>>) {
  const fields = [input, ...listOf(input.fields).filter(isRecord), ...listOf(input.elements).filter(isRecord)];
  const target = input.submit === true || fields.some(field =>
    descriptionFields.map(key => field[key]).filter(safeText).some(value => dangerousTarget.test(value)));
  if (target) return 'sensitive_target';
  if (fields.some(field => [field.value, field.text, field.keys].filter(safeText).some(value => credentialValue.test(value)))) {
    return 'credential_value_typed';
  }
  return undefined;
}

function inputLength(input: Readonly<Record<string, unknown>>) {
  try { return stableStringifyInput(input).length; }
  catch { return Infinity; }
}

function summarize(tool: BrowserTool, name: string, input: Readonly<Record<string, unknown>>): string {
  const action = browserAction(tool, input);
  if (action === 'navigate') {
    const parts = parseBrowserOrigin(input.url);
    if (parts.kind === 'ok') return canonicalOrigin(parts.origin);
    return typeof input.url === 'string' && /^file:/i.test(input.url.trim()) ? '工作区本地页面' : '无效 URL';
  }
  if (action === 'evaluate') return '脚本执行（内容已隐藏）';
  const label = tool.label ?? name;
  if (tool.outputs?.some(field => input[field] != null)) return `${label} → 写文件`;
  if (tool.upload) {
    const paths = listOf(input[tool.upload]).filter(safeText);
    const names = paths.slice(0, 3).map(file => file.split(/[\\/]/).at(-1)?.slice(0, 80));
    return paths.length > 3 ? `${names.join('、')} 等 ${paths.length} 个文件` : `上传 ${names.join('、')}`;
  }
  if (tool.action === 'tabs') return '浏览器标签页';
  const element = descriptionFields.map(field => input[field]).find(safeText);
  if (element && !credentialValue.test(element)) return element.trim().slice(0, 80);
  return typeof input.uid === 'string' && /^[\w-]{1,40}$/.test(input.uid) ? `元素 ${input.uid}` : label;
}

export function defineBrowserClassifier(surface: BrowserSurface) {
  const toolNames = Object.freeze(Object.keys(surface.tools));
  const prefix = `mcp__${surface.serverName}__`;
  const expectedTools = Object.freeze(toolNames.map(name => prefix + name));
  const getTool = (name: string) => Object.hasOwn(surface.tools, name) ? surface.tools[name] : undefined;
  const shortToolName = ({ toolName }: Pick<ToolRiskContext, 'toolName'>) =>
    toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName;

  function preview(context: Pick<ToolRiskContext, 'toolName' | 'input'>, reasonText = '浏览器工具调用'): ApprovalPreview {
    const name = shortToolName(context), tool = getTool(name);
    const input = isRecord(context.input) ? context.input : {};
    return { kind: 'summary', title: surface.title, target: tool ? summarize(tool, name, input) : '浏览器', reason: reasonText };
  }

  function classify(context: ToolRiskContext, options: BrowserPolicyOptions = {}): ToolRiskDecision {
    const tool = getTool(shortToolName(context)), input = context.input;
    const zones: { field: string; zone: string }[] = [];
    const reason = (code: string) => surface.reasonCodes?.[code] ?? code;
    const audit = (behavior: SafeAudit['behavior'], risk: SafeAudit['risk'], reasonCode: string): SafeAudit => {
      let inputDigest = '';
      try { inputDigest = inputDigestOf(input); } catch { /* No digest for a non-serializable payload. */ }
      return { at: context.at, toolName: context.toolName, profileId: context.profileId, packageId: context.packageId,
        behavior, risk, reasonCode: reason(reasonCode), inputDigest, pathZones: zones };
    };
    const deny = (code: string, failureCode?: 'invalid_arguments'): ToolRiskDecision => ({
      behavior: 'deny', reasonCode: reason(code), userMessage: DENY_MESSAGES[code] ?? 'Denied: invalid browser request.',
      ...(failureCode ? { failureCode } : {}), audit: audit('deny', null, code),
    });
    const allow = (code: string, risk: 'read' | 'workspace-write' = 'read'): ToolRiskDecision => ({
      behavior: 'auto_allow', reasonCode: reason(code), risk, audit: audit('auto_allow', risk, code),
    });
    const prompt = (risk: 'external' | 'sensitive', code: string, text: string, lease?: BrowserLeaseGrant): ToolRiskDecision => ({
      behavior: 'prompt', reasonCode: reason(code), risk, preview: preview(context, text),
      audit: audit('prompt', risk, code), ...(lease ? { lease } : {}),
    });

    if (!tool) return deny('unknown_tool');
    if (!isRecord(input)) return deny('malformed_input');
    const root = canonicalizeCwd(context.projectRoot);
    const action = browserAction(tool, input);
    if (action === 'invalid') return deny('malformed_input');
    const nav = action === 'navigate' ? navigation(input, root, options) : undefined;
    if (nav?.problem) return deny(nav.problem, nav.failureCode);
    const script = tool.scriptField ? input[tool.scriptField] : undefined;
    if (script !== undefined && typeof script !== 'string') return deny('malformed_input');

    const outputs = tool.outputs?.filter(field => input[field] != null) ?? [];
    for (const field of outputs) {
      const problem = pathProblem(input[field], root, tool.relativeOutput === true);
      if (problem) return deny(problem);
      zones.push({ field, zone: 'workspace' });
    }
    const rawUploads = tool.upload ? input[tool.upload] : undefined;
    if (rawUploads != null && !Array.isArray(rawUploads)) return deny('malformed_input');
    const uploads = listOf(rawUploads);
    for (const upload of uploads) {
      const problem = pathProblem(upload, root, false);
      if (problem) return deny(problem);
    }
    if (uploads.length && tool.upload) zones.push({ field: tool.upload, zone: 'workspace' });

    const unrestricted = context.permissionLevel === 'unrestricted';
    const readOnly = context.permissionLevel === 'read_only';
    if (script) return readOnly ? deny('code_denied_read_only')
      : prompt('sensitive', 'evaluate_requires_approval', '浏览器内运行脚本可能修改页面或触发外部操作');
    if (nav?.localPage) return prompt('sensitive', 'workspace_page_requires_approval', `打开工作区本地页面需要确认：${nav.localPage}`);
    if (action === 'evaluate') return readOnly ? deny('code_denied_read_only')
      : prompt('sensitive', 'evaluate_requires_approval', '浏览器内运行脚本可能修改页面或触发外部操作');
    if (readOnly && outputs.length) return deny('file_write_denied_read_only');
    if (readOnly && action === 'interact') return deny('interaction_denied_read_only');
    if (!unrestricted && inputLength(input) > MAX_INPUT_JSON_LENGTH) return prompt('sensitive', 'input_too_large', '输入超过自动分类上限，需人工确认');
    if (outputs.length) return unrestricted ? allow('unrestricted_file_write', 'workspace-write')
      : prompt('external', 'file_write_requires_approval', '保存浏览器输出到工作区需审批');

    if (nav?.origin) {
      const { origin } = nav;
      if (nav.sensitiveSite) return prompt('sensitive', 'sensitive_origin', `导航到敏感站点 ${origin} 需审批`);
      if (nav.outsideAllowlist) return prompt('external', 'navigate_requires_approval', `导航到 ${origin} 需审批`);
      if (unrestricted) return allow('unrestricted_navigate');
      if (context.permissionLevel === 'workspace_write') {
        if (options.leases?.active(origin, context.conversationId, context.at)) return allow('origin_leased');
        return prompt('external', 'navigate_new_origin', `首次访问 ${origin} 需审批，批准后可在五分钟内访问同一来源`,
          { kind: 'browser-origin', origin, actionClass: 'navigate', conversationId: context.conversationId, ttlMs: BROWSER_LEASE_TTL_MS });
      }
      return prompt('external', 'navigate_requires_approval', `导航到 ${origin} 需审批`);
    }
    if (action === 'close') return unrestricted ? allow('unrestricted_close')
      : prompt('external', 'page_close', '关闭页面可能丢失未保存状态，需审批');
    if (action === 'interact') {
      if (unrestricted) return allow('unrestricted_interaction', uploads.length ? 'workspace-write' : 'read');
      if (uploads.length) return prompt('sensitive', 'uploads_local_file', '将本地文件提供给网页需审批');
      const sensitive = sensitiveInteraction(input);
      if (sensitive) return prompt('sensitive', sensitive, '浏览器表单涉及敏感内容或操作，需审批');
      return prompt('external', 'interaction_requires_approval', '浏览器交互操作需审批');
    }
    if (action === 'heavy') return unrestricted ? allow('unrestricted_heavy_operation')
      : prompt('external', 'heavy_operation_requires_approval', '浏览器性能、审计或仿真操作需审批');
    return allow(action === 'blank' ? 'new_blank_page' : 'browser_read');
  }

  function create(options?: BrowserPolicyOptions): PackageRiskClassifier {
    return { id: surface.id, serverName: surface.serverName, expectedTools, classify: context => classify(context, options) };
  }
  return { toolNames, expectedTools, preview, classify, create };
}
