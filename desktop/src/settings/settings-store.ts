import {
  collaborationLearningSettings,
  DEFAULT_COLLABORATION_LEARNING,
  type CollaborationLearningSettings,
} from './collaboration-learning'
import {
  mediaGenerationSettings,
  DEFAULT_MEDIA_GENERATION,
  type MediaGenerationSettings,
} from './media-generation'
import {
  agentLearningSettings,
  DEFAULT_AGENT_LEARNING,
  type AgentLearningSettings,
} from './agent-learning'
import {
  workflowLearningSettings,
  DEFAULT_WORKFLOW_LEARNING,
  type WorkflowLearningSettings,
} from './workflow-learning'
import { settingsNotices, withoutSettingsNotice, type SettingsNotice } from './settings-notices'
import {
  desktopNotifications,
  DEFAULT_DESKTOP_NOTIFICATIONS,
  type DesktopNotificationSettings,
} from './desktop-notifications'
import { DEFAULT_SUBAGENT_MODE, type SubagentMode } from './subagent-mode'
import {
  checkLearningSettings,
  DEFAULT_CHECK_LEARNING,
  type CheckLearningSettings,
} from './check-learning'
// Trylo Desktop — Settings store.
//
// v1.15: persistent settings for the Trylo CLI spawn. The
// shape mirrors the legacy `tryloCode` configuration in
// `mini-vscode-agent/extension.js` — see that file's
// `buildConfigFromVscode` + `readConfig` for the upstream
// reference. We port the fields the desktop app actually
// uses; further fields belong in Phase 3.
//
// v1.15.2: vision + summary sub-connection groups added.
// Same shape as the primary group (providerId / apiFormat /
// endpoint / apiKey / model / apiKeyHeader / apiKeyPrefix /
// extraHeadersText + a `usePrimaryConnection` toggle to
// fall back to the primary fields without re-typing them).
//
// v1.16.6: `remote` group added (migration spec §8.1 / arch §7).
// Desktop-side remote gateway knobs: enabled / port / publicUrl /
// tunnelMode / autoStartTunnel / cloudflaredPath. Defaults mirror the
// legacy plugin (`config.get('enabled', false)`) and the vendored
// gateway's default port 49380.
//
// Field map (extension.js → TryloSettings):
//   apiKey              ← context.secrets.get(K.apiKey)
//   apiHost             ← tryloCode.apiHost / endpoint
//   apiModel            ← primaryModel
//   apiFormat           ← 'anthropic' (default) | 'openai'
//   apiKeyHeader        ← apiKeyHeader
//   apiKeyPrefix        ← apiKeyPrefix
//   extraHeadersText    ← extraHeadersText (JSON)
//   providerId          ← providerId
//   systemPrompt        ← storedSystemPrompt
//   permissionMode      ← permissionMode (chat/plan/agent)
//   vision.*            ← visionProviderId, visionModel,
//                          visionEndpoint, visionApiKey,
//                          visionApiKeyHeader, ...
//   summary.*           ← summaryProviderId, summaryModel,
//                          summaryEndpoint, summaryApiKey,
//                          ...
//   cliPath             ← (desktop-only)
//   workspace           ← (desktop-only)
//
// Storage: localStorage under "trylo:settings:v1" for now.
// Phase 3 will move *Key fields to a Rust-side encrypted
// store (keyring / stronghold).

export type ApiFormat = 'anthropic' | 'openai'
import { parseReasoningEffort, type ReasoningEffort } from './reasoning-effort'
import { parseModelContextPreferences, type ModelContextPreferences } from './context-window'
import { parseModelReasoningPreferences, type ModelReasoningPreferences } from './model-reasoning'
export type SettingsSaveIntent = 'connection' | 'preferences'
/** Legacy permission mode kept only for one-way migration (P2, spec §4.4).
 *  New code must consume `PermissionLevel` from
 *  `../permission/permission-policy.ts`; the picker no longer writes this
 *  field, but `loadSettings` still reads it so an existing user keeps
 *  their old selection when the picker ships. */
export type PermissionMode = 'chat' | 'plan' | 'agent'
/** Re-exported here for convenience — the UI picker and any settings
 *  consumer that needs to know the runtime-native mode imports it from
 *  this module so the type surface stays alongside the persisted
 *  defaults. The mapping itself lives in permission-policy.ts. */
import type { PermissionLevel } from '../permission/permission-policy'
import {
  DEFAULT_LEARNING_INFERENCE,
  DEFAULT_USER_LEARNING_SETTINGS,
  type EnforcementMode,
  type UserLearningSettings,
} from '../user-learning/types'

/** The native macOS companion has its own opt-in, independent of the Windows setting. */
export interface CompanionSettings {
  readonly enabled: boolean
  readonly macosEnabled?: boolean
}

/** Remote access (migration spec §8.1, arch §7). Effective on Windows /
 *  Tauri only; the controller reads this group defensively. Defaults mirror
 *  the legacy plugin (`enabled` → `config.get('enabled', false)`). */
export interface RemoteSettings {
  readonly connectionMode?: 'tunnel' | 'server'
  readonly relayUrl?: string
  readonly enabled: boolean
  readonly port: number
  readonly publicUrl: string
  readonly tunnelMode: 'named' | 'quick' | 'manual' | 'off'
  readonly autoStartTunnel: boolean
  readonly cloudflaredPath: string
}

/** A sub-connection (vision / summary). Mirrors the primary
 *  connection but with a `usePrimaryConnection` shortcut. */
export interface SubConnection {
  readonly usePrimaryConnection: boolean
  readonly providerId: string
  readonly apiFormat: ApiFormat
  readonly endpoint: string
  readonly apiKey: string
  readonly model: string
  readonly apiKeyHeader: string
  readonly apiKeyPrefix: string
  readonly extraHeadersText: string
}

/**
 * A named snapshot of a full connection config. Letting the user save
 * several of these ("我的配置") solves the "保存我填过的模型配置 / 切换不同
 * 配置 / 支持不同模型名" gap: each profile stores the whole connection
 * (key / host / model / format / headers), and selecting a profile loads
 * it into the active primary connection.
 */
export interface ModelProfile {
  readonly id: string
  readonly name: string
  readonly apiKey: string
  readonly apiHost: string
  readonly apiModel: string
  readonly reasoningEffort?: ReasoningEffort
  readonly apiFormat: ApiFormat
  readonly apiKeyHeader: string
  readonly apiKeyPrefix: string
  readonly extraHeadersText: string
  readonly providerId: string
}

/** Create a stable unique profile id. Works in Tauri's browser runtime. */
export function createProfileId(): string {
  const c = (typeof crypto !== 'undefined' ? crypto : null) as
    | (Crypto & {
        getRandomValues?: <T extends ArrayBufferView>(a: T) => T
      })
    | null
  if (c?.getRandomValues) {
    const u = new Uint32Array(4)
    c.getRandomValues(u)
    return `cfg-${u.reduce((a, n) => a + n.toString(16), '')}`
  }
  return `cfg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

/** The full connection subset (all ModelProfile fields except id/name). */
export type ModelConnectionFields = Omit<ModelProfile, 'id' | 'name'>

type ConnectionSource = Pick<
  TryloSettings,
  | 'apiKey'
  | 'apiHost'
  | 'apiModel'
  | 'reasoningEffort'
  | 'apiFormat'
  | 'apiKeyHeader'
  | 'apiKeyPrefix'
  | 'extraHeadersText'
  | 'providerId'
>

/** Snapshot the primary connection fields from settings or a profile. */
export function connectionFields(s: ConnectionSource): ModelConnectionFields {
  return {
    apiKey: s.apiKey,
    apiHost: s.apiHost,
    apiModel: s.apiModel,
    reasoningEffort: s.reasoningEffort,
    apiFormat: s.apiFormat,
    apiKeyHeader: s.apiKeyHeader,
    apiKeyPrefix: s.apiKeyPrefix,
    extraHeadersText: s.extraHeadersText,
    providerId: s.providerId,
  }
}

/** Compare only the canonical connection fields, including wire format and provider. */
export function sameConnection(a: ModelConnectionFields, b: ModelConnectionFields): boolean {
  return (Object.keys(connectionFields(a)) as (keyof ModelConnectionFields)[]).every(
    (key) => a[key] === b[key],
  )
}

/** Editing a connection creates a custom selection unless it still matches a saved profile.
 *  Named profiles are changed only by the user's explicit overwrite action. */
export function settingsForSave(previous: TryloSettings, next: TryloSettings): TryloSettings {
  const edited = !sameConnection(previous, next)
  const active = next.modelProfiles.find((profile) => profile.id === next.activeModelProfileId)
  return {
    ...next,
    poolModel: edited && next.poolModel === previous.poolModel ? '' : next.poolModel,
    activeModelProfileId: active && sameConnection(active, next) ? active.id : '',
  }
}

/** Apply a profile to the active primary connection. Never touches pool. */
export function applyProfile(s: TryloSettings, profile: ModelProfile): TryloSettings {
  return {
    ...s,
    ...connectionFields(profile),
    activeModelProfileId: profile.id,
  }
}

/** Add or replace (by id) a profile; returns a new settings copy. */
export function upsertProfile(s: TryloSettings, profile: ModelProfile): TryloSettings {
  const existing = s.modelProfiles.some((p) => p.id === profile.id)
  const modelProfiles = existing
    ? s.modelProfiles.map((p) => (p.id === profile.id ? profile : p))
    : [...s.modelProfiles, profile]
  return { ...s, modelProfiles }
}

/** Remove a profile; clears the active pointer when it pointed at it. */
export function removeProfile(s: TryloSettings, id: string): TryloSettings {
  const modelProfiles = s.modelProfiles.filter((p) => p.id !== id)
  const activeModelProfileId = s.activeModelProfileId === id ? '' : s.activeModelProfileId
  return { ...s, modelProfiles, activeModelProfileId }
}

export interface TryloSettings {
  readonly mediaGeneration?: MediaGenerationSettings
  /** Working windows and declared capacities, scoped to endpoint/protocol/model. */
  readonly modelContextPreferences?: ModelContextPreferences
  readonly modelReasoningPreferences?: ModelReasoningPreferences
  // ── Primary connection ──────────────────────────────────
  readonly apiKey: string
  readonly apiHost: string
  readonly apiModel: string
  /** Absent means the provider default, never an implicit low effort. */
  readonly reasoningEffort?: ReasoningEffort
  /**
   * v-modelsel: active built-in free-compute pool model override
   * ('' = none). Distinct from `apiModel` — the pool override never
   * clobbers the user's own configured model, so switching to the
   * pool and back always restores their model. Effective model for a
   * run = `poolModel || apiModel`.
   */
  readonly poolModel: string
  /**
   * Named connection snapshots (我的配置). Each entry holds a full
   * connection; selecting one loads it into the primary fields above.
   */
  readonly modelProfiles: readonly ModelProfile[]
  /** The profile (in `modelProfiles`) currently driving the primary
   *  connection, '' = none (the loose primary fields are the source). */
  readonly activeModelProfileId: string
  readonly apiFormat: ApiFormat
  readonly apiKeyHeader: string
  readonly apiKeyPrefix: string
  readonly extraHeadersText: string
  readonly providerId: string
  // ── Behavior ────────────────────────────────────────────
  readonly systemPrompt: string
  /** Legacy `chat | plan | agent`. Read once at load to seed
   *  `permissionLevel`; the picker no longer writes it. */
  readonly permissionMode: PermissionMode
  /** P2 (spec §4.4): the UI permission level. Preferred source for the
   *  picker + the runtime args; legacy `permissionMode` is the
   *  one-shot fallback for existing users. */
  readonly permissionLevel: PermissionLevel
  // ── Sub-connections ─────────────────────────────────────
  readonly vision: SubConnection
  readonly summary: SubConnection
  // ── Desktop pet (spec §6.5) ─────────────────────────────
  readonly companion: CompanionSettings
  // ── Remote access (spec §8.1 / arch §7) ─────────────────
  readonly remote: RemoteSettings
  /** PR-6 / 电脑控制 (Computer Use): explicit switch for the Windows desktop
   *  control tools (windows-mcp, MCP server `trylo-windows`). Default `true`
   *  Legacy persisted field. User-facing defaults now always mount desktop
   *  control; loading settings normalizes it to true. Per-action consent
   *  remains separate from mounting the default tool. */
  readonly workComputer: boolean
  readonly macosComputerUse?: boolean
  /** PR-7 (spec §4.1/§10.x): explicit 浏览器调试 capability switch. `false`
   *  (the default) keeps the default Work Profile with Playwright. `true`
   *  swaps Playwright OUT for the pinned Chrome DevTools MCP surface
   *  (`work.browser-debug.v1`) — §4.1: the two browser surfaces are never
   *  co-resident, and the model can never pull the debug Profile in by
   *  itself. */
  readonly workBrowserDebug: boolean
  /** TRYLO-CAD-EDA-TOOL-ADAPTER §4: explicit CAD/EDA capability switch.
   *  `false` (the default) keeps the default Work Profile. `true` upgrades
   *  Work sends to `work.cad.v1`, which carries the six pinned CAD/EDA
   *  adapter surfaces (SolidWorks / AutoCAD / KiCad / 嘉立创EDA / FreeCAD /
   *  Blender) plus windows-mcp (live-window acceptance is part of the CAD
   *  quality bar) and officecli (CAD work ends in acceptance reports/decks)
   *  behind the host classifier — each degraded honestly to
   *  an unavailable capability when its host application is missing.
   *  Highest Work-profile priority (2026-09-06: previously 电脑控制 always
   *  shadowed it, so the CAD adapters were unreachable in practice). */
  readonly workCad: boolean
  /** TRYLO-DUAL-SURFACE-SPEC §2.4: Hermes learning for the Work surface.
   *  Default `true`. `false` turns Work mirror + review OFF (Code and User
   *  Learning unaffected). NOT a User Learning setting — modelled as its own
   *  top-level flag so the Work task-plane gate can read it independently. */
  readonly hermesWorkLearning: boolean
  readonly workspace: string
  /** Optional custom CLI home (`TRYLO_HOME`), moving sessions/checkpoints/credentials off C:. Empty = default `~/.trylo`. */
  readonly tryloHome?: string
  readonly userLearning: UserLearningSettings
  readonly workflowLearning?: WorkflowLearningSettings
  readonly agentLearning?: AgentLearningSettings
  /** Dismissible UI-only notices for retired stored settings. */
  readonly settingsNotices?: readonly SettingsNotice[]
  readonly checkLearning?: CheckLearningSettings
  readonly collaborationLearning?: CollaborationLearningSettings
  /** Delegation preference for personal Code and Work turns. */
  readonly subagentMode?: SubagentMode
  /** Native OS toast preferences for background task events. */
  readonly desktopNotifications?: DesktopNotificationSettings
}

const STORAGE_KEY = 'trylo:settings:v1'
const STORAGE_BACKUP_KEY = 'trylo:settings:v1:backup'

const DEFAULTS: TryloSettings = {
  mediaGeneration: DEFAULT_MEDIA_GENERATION,
  modelContextPreferences: {},
  modelReasoningPreferences: {},
  apiKey: '',
  apiHost: '',
  apiModel: '',
  poolModel: '',
  modelProfiles: [],
  activeModelProfileId: '',
  apiFormat: 'anthropic',
  apiKeyHeader: '',
  apiKeyPrefix: '',
  extraHeadersText: '{}',
  providerId: '',
  systemPrompt: '',
  permissionMode: 'agent',
  permissionLevel: 'workspace_write',
  vision: subConnectionDefaults(),
  summary: subConnectionDefaults(),
  companion: { enabled: true },
  remote: remoteSettingsDefaults(),
  workBrowserDebug: false,
  workComputer: true,
  workCad: false,
  hermesWorkLearning: true,
  workspace: '',
  tryloHome: '',
  userLearning: { ...DEFAULT_USER_LEARNING_SETTINGS, defaultMode: 'enforced' },
  workflowLearning: { ...DEFAULT_WORKFLOW_LEARNING },
  agentLearning: { ...DEFAULT_AGENT_LEARNING },
  settingsNotices: [],
  checkLearning: { ...DEFAULT_CHECK_LEARNING },
  collaborationLearning: { ...DEFAULT_COLLABORATION_LEARNING },
  subagentMode: DEFAULT_SUBAGENT_MODE,
  desktopNotifications: DEFAULT_DESKTOP_NOTIFICATIONS,
}

function subConnectionDefaults(): SubConnection {
  return {
    usePrimaryConnection: true,
    providerId: '',
    apiFormat: 'anthropic',
    endpoint: '',
    apiKey: '',
    model: '',
    apiKeyHeader: '',
    apiKeyPrefix: '',
    extraHeadersText: '{}',
  }
}

/** Defaults for the remote group. Exported so callers (Settings UI, tests)
 *  share one source of truth. Mirror the legacy plugin defaults. */
export function remoteSettingsDefaults(): RemoteSettings {
  return {
    connectionMode: 'tunnel',
    relayUrl: 'https://relay.trylocode.me',
    enabled: false,
    port: 49380,
    publicUrl: '',
    tunnelMode: 'named',
    autoStartTunnel: true,
    cloudflaredPath: '',
  }
}

const VALID_API_FORMAT: ReadonlySet<ApiFormat> = new Set(['anthropic', 'openai'])
const VALID_PERMISSION_MODE: ReadonlySet<PermissionMode> = new Set(['chat', 'plan', 'agent'])
const VALID_REMOTE_TUNNEL_MODE: ReadonlySet<RemoteSettings['tunnelMode']> = new Set([
  'named',
  'quick',
  'manual',
  'off',
])

function objectRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

function stringValue(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

export function normalizeTryloHome(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.includes('\0') ? '' : trimmed
}

/** Canonical env override for the configured CLI home directory (`TRYLO_HOME`). */
export function tryloHomeEnv(tryloHome: string | undefined): Readonly<Record<string, string>> {
  const normalized = normalizeTryloHome(tryloHome)
  return normalized.length > 0 ? { TRYLO_HOME: normalized } : {}
}

/**
 * Settings are persisted user data, so schema evolution is field-tolerant:
 * one newly added or malformed field must never erase unrelated credentials.
 * Unknown fields are ignored and missing/invalid fields fall back individually.
 */
function migrateSubConnection(value: unknown, fallback: SubConnection): SubConnection {
  const stored = objectRecord(value)
  if (!stored) return { ...fallback }
  return {
    usePrimaryConnection:
      typeof stored['usePrimaryConnection'] === 'boolean'
        ? stored['usePrimaryConnection']
        : fallback.usePrimaryConnection,
    providerId: stringValue(stored['providerId'], fallback.providerId),
    apiFormat: VALID_API_FORMAT.has(stored['apiFormat'] as ApiFormat)
      ? (stored['apiFormat'] as ApiFormat)
      : fallback.apiFormat,
    endpoint: stringValue(stored['endpoint'], fallback.endpoint),
    apiKey: stringValue(stored['apiKey'], fallback.apiKey),
    model: stringValue(stored['model'], fallback.model),
    apiKeyHeader: stringValue(stored['apiKeyHeader'], fallback.apiKeyHeader),
    apiKeyPrefix: stringValue(stored['apiKeyPrefix'], fallback.apiKeyPrefix),
    extraHeadersText: stringValue(stored['extraHeadersText'], fallback.extraHeadersText),
  }
}

/** Field-tolerant remote group migration (spec §8.1). A malformed remote
 *  block must never erase unrelated credentials — each field falls back
 *  individually. */
function migrateRemoteSettings(value: unknown, fallback: RemoteSettings): RemoteSettings {
  const stored = objectRecord(value)
  if (!stored) return { ...fallback }
  return {
    connectionMode:
      stored['connectionMode'] === 'server' || stored['connectionMode'] === 'tunnel'
        ? stored['connectionMode']
        : stored['publicUrl'] || stored['cloudflaredPath']
          ? 'tunnel'
          : undefined,
    relayUrl: stringValue(stored['relayUrl'], fallback.relayUrl || 'https://relay.trylocode.me'),
    enabled: typeof stored['enabled'] === 'boolean' ? stored['enabled'] : fallback.enabled,
    port:
      typeof stored['port'] === 'number' && Number.isFinite(stored['port']) && stored['port'] > 0
        ? stored['port']
        : fallback.port,
    publicUrl: stringValue(stored['publicUrl'], fallback.publicUrl),
    tunnelMode: VALID_REMOTE_TUNNEL_MODE.has(stored['tunnelMode'] as RemoteSettings['tunnelMode'])
      ? (stored['tunnelMode'] as RemoteSettings['tunnelMode'])
      : fallback.tunnelMode,
    autoStartTunnel:
      typeof stored['autoStartTunnel'] === 'boolean'
        ? stored['autoStartTunnel']
        : fallback.autoStartTunnel,
    cloudflaredPath: stringValue(stored['cloudflaredPath'], fallback.cloudflaredPath),
  }
}

function migrateModelProfiles(value: unknown): readonly ModelProfile[] {
  if (!Array.isArray(value)) return []
  const profiles: ModelProfile[] = []
  for (const raw of value) {
    const rec = objectRecord(raw)
    if (!rec) continue
    profiles.push({
      id: stringValue(rec['id'], createProfileId()),
      name: stringValue(rec['name'], '未命名配置'),
      apiKey: stringValue(rec['apiKey'], ''),
      apiHost: stringValue(rec['apiHost'], ''),
      apiModel: stringValue(rec['apiModel'], ''),
      reasoningEffort: parseReasoningEffort(rec['reasoningEffort']),
      apiFormat: VALID_API_FORMAT.has(rec['apiFormat'] as ApiFormat)
        ? (rec['apiFormat'] as ApiFormat)
        : DEFAULTS.apiFormat,
      apiKeyHeader: stringValue(rec['apiKeyHeader'], ''),
      apiKeyPrefix: stringValue(rec['apiKeyPrefix'], ''),
      extraHeadersText: stringValue(rec['extraHeadersText'], '{}'),
      providerId: stringValue(rec['providerId'], ''),
    })
  }
  return profiles
}

function migrateSettings(value: unknown): TryloSettings | null {
  const stored = objectRecord(value)
  if (!stored) return null
  const companion = objectRecord(stored['companion'])
  // P2: prefer the new `permissionLevel`; fall back to a one-shot
  // migration of the legacy `permissionMode` (chat/plan/agent). The
  // legacy field is still accepted on read so a downgrade is not
  // destructive; the picker does NOT write it.
  //
  // When the user has never set EITHER field, return the
  // recommended default (`workspace_write`) — NOT the
  // migration of the legacy default, which would land on
  // `unrestricted`. The legacy default `agent` is a hostile
  // choice for a new user; the migration is a one-shot read
  // helper, not a way to set the default.
  const hasLegacy =
    'permissionMode' in stored &&
    VALID_PERMISSION_MODE.has(stored['permissionMode'] as PermissionMode)
  const hasNew =
    'permissionLevel' in stored && parsePermissionLevel(stored['permissionLevel']) !== null
  const legacyMode = hasLegacy ? (stored['permissionMode'] as PermissionMode) : null
  let resolvedLevel: PermissionLevel
  if (hasNew) {
    resolvedLevel = parsePermissionLevel(stored['permissionLevel'])!
  } else if (hasLegacy) {
    resolvedLevel = legacyPermissionMigration(legacyMode!)
  } else {
    resolvedLevel = DEFAULT_PERMISSION_LEVEL
  }
  return {
    modelContextPreferences: parseModelContextPreferences(stored['modelContextPreferences']),
    mediaGeneration: mediaGenerationSettings(stored['mediaGeneration']),
    modelReasoningPreferences: parseModelReasoningPreferences(stored['modelReasoningPreferences']),
    apiKey: stringValue(stored['apiKey'], DEFAULTS.apiKey),
    apiHost: stringValue(stored['apiHost'], DEFAULTS.apiHost),
    apiModel: stringValue(stored['apiModel'], DEFAULTS.apiModel),
    reasoningEffort: parseReasoningEffort(stored['reasoningEffort']),
    poolModel: stringValue(stored['poolModel'], DEFAULTS.poolModel),
    modelProfiles: migrateModelProfiles(stored['modelProfiles']),
    activeModelProfileId: stringValue(
      stored['activeModelProfileId'],
      DEFAULTS.activeModelProfileId,
    ),
    apiFormat: VALID_API_FORMAT.has(stored['apiFormat'] as ApiFormat)
      ? (stored['apiFormat'] as ApiFormat)
      : DEFAULTS.apiFormat,
    apiKeyHeader: stringValue(stored['apiKeyHeader'], DEFAULTS.apiKeyHeader),
    apiKeyPrefix: stringValue(stored['apiKeyPrefix'], DEFAULTS.apiKeyPrefix),
    extraHeadersText: stringValue(stored['extraHeadersText'], DEFAULTS.extraHeadersText),
    providerId: stringValue(stored['providerId'], DEFAULTS.providerId),
    systemPrompt: stringValue(stored['systemPrompt'], DEFAULTS.systemPrompt),
    // Legacy field: read verbatim (so the round-trip is lossless),
    // but the picker never writes it.
    permissionMode: hasLegacy ? legacyMode! : DEFAULTS.permissionMode,
    permissionLevel: resolvedLevel,
    vision: migrateSubConnection(stored['vision'], DEFAULTS.vision),
    summary: migrateSubConnection(stored['summary'], DEFAULTS.summary),
    companion: {
      enabled:
        typeof companion?.['enabled'] === 'boolean'
          ? companion['enabled']
          : DEFAULTS.companion.enabled,
      ...(typeof companion?.['macosEnabled'] === 'boolean'
        ? { macosEnabled: companion['macosEnabled'] }
        : {}),
    },
    remote: migrateRemoteSettings(stored['remote'], DEFAULTS.remote),
    // Office/browser/desktop control are the user-requested shared defaults.
    // Keep the legacy field readable without restoring an obsolete opt-out.
    workComputer: true,
    ...(typeof stored['macosComputerUse'] === 'boolean'
      ? { macosComputerUse: stored['macosComputerUse'] }
      : {}),
    workBrowserDebug: stored['workBrowserDebug'] === true,
    workCad: stored['workCad'] === true,
    // Whitelist: absent (= never persisted) ⇒ default `true`; an explicit
    // `false` persists the user's opt-out (spec §2.4).
    hermesWorkLearning: stored['hermesWorkLearning'] !== false,
    workspace: stringValue(stored['workspace'], DEFAULTS.workspace),
    tryloHome: normalizeTryloHome(stored['tryloHome']),
    userLearning: migrateUserLearning(stored['userLearning'], DEFAULTS.userLearning),
    workflowLearning: workflowLearningSettings(stored['workflowLearning']),
    agentLearning: agentLearningSettings(stored['agentLearning']),
    settingsNotices: settingsNotices(stored),
    checkLearning: checkLearningSettings(stored['checkLearning']),
    collaborationLearning: collaborationLearningSettings(stored['collaborationLearning']),
    subagentMode: stored['subagentMode'] === 'automatic' ? 'automatic' : DEFAULT_SUBAGENT_MODE,
    desktopNotifications: desktopNotifications(stored['desktopNotifications']),
  }
}

const VALID_ENFORCEMENT: ReadonlySet<EnforcementMode> = new Set(['shadow', 'enforced', 'off'])

function migrateUserLearning(value: unknown, fallback: UserLearningSettings): UserLearningSettings {
  const stored = objectRecord(value)
  if (!stored) return { ...fallback, dimensionMode: { ...fallback.dimensionMode } }
  const mode = stored['defaultMode']
  return {
    enabled: typeof stored['enabled'] === 'boolean' ? stored['enabled'] : fallback.enabled,
    defaultMode: VALID_ENFORCEMENT.has(mode as EnforcementMode)
      ? (mode as EnforcementMode)
      : fallback.defaultMode,
    dimensionMode: isObject(stored['dimensionMode'])
      ? {
          ...fallback.dimensionMode,
          ...(stored['dimensionMode'] as UserLearningSettings['dimensionMode']),
        }
      : { ...fallback.dimensionMode },
    cognitionEnabled:
      typeof stored['cognitionEnabled'] === 'boolean'
        ? stored['cognitionEnabled']
        : fallback.cognitionEnabled,
    inference: isObject(stored['inference'])
      ? {
          ...DEFAULT_LEARNING_INFERENCE,
          ...fallback.inference,
          ...(stored['inference'] as Partial<typeof DEFAULT_LEARNING_INFERENCE>),
        }
      : (fallback.inference ?? DEFAULT_LEARNING_INFERENCE),
    teamAccessEnabled:
      typeof stored['teamAccessEnabled'] === 'boolean'
        ? stored['teamAccessEnabled']
        : (fallback.teamAccessEnabled ?? false),
    // Foundation spec §9.4 / Pitfall 27: must be whitelisted here or the
    // user's toggle is silently dropped on every migrate.
    teamComposerEnabled:
      typeof stored['teamComposerEnabled'] === 'boolean'
        ? stored['teamComposerEnabled']
        : (fallback.teamComposerEnabled ?? false),
    userLearningV2Coordinator:
      typeof stored['userLearningV2Coordinator'] === 'boolean'
        ? stored['userLearningV2Coordinator']
        : (fallback.userLearningV2Coordinator ?? true),
    userLearningBehaviorCommitments:
      typeof stored['userLearningBehaviorCommitments'] === 'boolean'
        ? stored['userLearningBehaviorCommitments']
        : (fallback.userLearningBehaviorCommitments ?? true),
    userLearningReceipts:
      typeof stored['userLearningReceipts'] === 'boolean'
        ? stored['userLearningReceipts']
        : (fallback.userLearningReceipts ?? true),
    userLearningOutcomeEvaluation:
      typeof stored['userLearningOutcomeEvaluation'] === 'boolean'
        ? stored['userLearningOutcomeEvaluation']
        : (fallback.userLearningOutcomeEvaluation ?? true),
    userLearningNoTraceMode:
      typeof stored['userLearningNoTraceMode'] === 'boolean'
        ? stored['userLearningNoTraceMode']
        : (fallback.userLearningNoTraceMode ?? true),
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function parseStoredSettings(raw: string | null): TryloSettings | null {
  if (!raw) return null
  try {
    return migrateSettings(JSON.parse(raw) as unknown)
  } catch {
    return null
  }
}
export function loadSettings(): TryloSettings {
  // Native resolution owns the new CLI entry; stored runtime choices are retired.
  return typeof window === 'undefined'
    ? DEFAULTS
    : (parseStoredSettings(window.localStorage.getItem(STORAGE_KEY)) ??
        parseStoredSettings(window.localStorage.getItem(STORAGE_BACKUP_KEY)) ??
        DEFAULTS)
}

export function saveSettings(s: TryloSettings): void {
  if (typeof window === 'undefined') return
  let previousRaw: string | null
  let reclaimedBackup = false
  try {
    const storage = window.localStorage
    previousRaw = storage.getItem(STORAGE_KEY)
    const persisted: Record<string, unknown> = { ...s, settingsNotices: settingsNotices(s) }
    delete persisted['routingLearningConfig']
    for (const key of ['cliPath', 'cliRuntimeProtocol', 'cliRuntimeSelection'])
      delete persisted[key]
    persisted['tryloHome'] = normalizeTryloHome(s.tryloHome)
    const raw = JSON.stringify(persisted)
    try {
      storage.setItem(STORAGE_KEY, raw)
    } catch (error) {
      // Reclaim only our redundant backup. Never discard the only valid copy
      // or unrelated history/learning data to make a settings write succeed.
      const backup = storage.getItem(STORAGE_BACKUP_KEY)
      if (
        !(error instanceof DOMException && error.name === 'QuotaExceededError') ||
        !parseStoredSettings(previousRaw) ||
        backup === null
      )
        throw error
      storage.removeItem(STORAGE_BACKUP_KEY)
      try {
        storage.setItem(STORAGE_KEY, raw)
        reclaimedBackup = true
      } catch (retryError) {
        try {
          storage.setItem(STORAGE_BACKUP_KEY, backup)
        } catch {
          /* primary remains intact */
        }
        throw retryError
      }
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'QuotaExceededError') {
      throw new Error(
        '浏览器本地存储额度已满（QuotaExceededError），设置未保存。请重新打开工作区以释放已落盘的会话副本后重试。',
      )
    }
    if (error instanceof DOMException && error.name === 'SecurityError') {
      throw new Error(
        '浏览器禁止访问本地存储（SecurityError），设置未保存。请检查应用的存储访问权限。',
      )
    }
    throw new Error('设置保存失败，未应用更改。请检查应用存储是否可用后重试。')
  }
  // Backup is best-effort and follows the primary commit: an optional backup
  // hitting quota must never silently keep the old primary connection active.
  try {
    if (!reclaimedBackup && parseStoredSettings(previousRaw))
      window.localStorage.setItem(STORAGE_BACKUP_KEY, previousRaw!)
  } catch {
    // The primary is already committed; retain any older backup as-is.
  }
}

/** Acknowledgment commits only current stored preferences, never unsaved form edits. */
export function dismissSettingsNotice(notice: SettingsNotice): void {
  const current = loadSettings()
  saveSettings({
    ...current,
    settingsNotices: withoutSettingsNotice(current.settingsNotices, notice),
  })
}

export const settingsDefaults = DEFAULTS

import {
  codePermissionMode,
  DEFAULT_PERMISSION_LEVEL,
  legacyPermissionMigration,
  parsePermissionLevel,
  toolsForLevel,
} from '../permission/permission-policy'

/**
 * Map the UI `PermissionLevel` to the CLI's `--permission-mode` value.
 * The picker no longer drives this directly — `App.onSend` resolves the
 * effective level once and snapshots it onto the run, but the run
 * pipeline still funnels through this single function so the CLI argv
 * stays consistent across the legacy and the new picker.
 */
export function permissionModeForCli(level: PermissionLevel): string {
  return codePermissionMode(level)
}

/** What to pass `--tools` as. Read-only level disables built-in tools. */
export function toolsForMode(level: PermissionLevel): string {
  return toolsForLevel(level)
}

/** Backwards-compatible helper for any code still passing a legacy
 *  `chat | plan | agent` shape through the old call sites. Routes
 *  through the same migration used at load time. */
export function legacyPermissionModeForCli(mode: PermissionMode): string {
  return codePermissionMode(legacyPermissionMigration(mode))
}
