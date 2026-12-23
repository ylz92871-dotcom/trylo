import type { CodeMode, TopLevelMode } from '../../host-adapter/types';
import {
  PERMISSION_LEVELS,
  describeLevel,
  type PermissionLevel,
} from '../../permission/permission-policy';
import type { ToolDestination } from '../tool-library/ToolLibraryPanel';
import type { CommandReceiptMessage } from './types';

export type ComposerCommandGroup =
  | 'session'
  | 'mode'
  | 'context'
  | 'settings'
  | 'tools'
  | 'info';

export interface ComposerCommandReceiptDetail {
  readonly label: string;
  readonly value: string;
}

export interface ComposerCommandReceiptUsage {
  readonly used: number;
  readonly total: number;
  readonly percent: number;
}

/** Structured outcome of a slash command, rendered inline in the transcript. */
export interface ComposerCommandReceipt {
  readonly command: string;
  readonly argument?: string;
  readonly label: string;
  readonly summary: string;
  readonly hint?: string;
  readonly details?: readonly ComposerCommandReceiptDetail[];
  readonly usage?: ComposerCommandReceiptUsage;
  readonly status: 'done' | 'info' | 'error';
  /** Surface whose conversation should receive this receipt when it differs
   *  from the surface the command was typed on (e.g. /plan from Work). */
  readonly target?: TopLevelMode;
}

let nextReceiptSequence = 0;

/** Build a persisted transcript receipt with a collision-resistant local id. */
export function commandReceiptMessage(receipt: ComposerCommandReceipt): CommandReceiptMessage {
  const now = Date.now();
  nextReceiptSequence = (nextReceiptSequence + 1) % 1_000_000;
  return {
    id: `command:${now.toString(36)}:${nextReceiptSequence.toString(36)}`,
    kind: 'command',
    role: 'system',
    createdAt: now,
    command: receipt.command,
    ...(receipt.argument ? { argument: receipt.argument } : {}),
    label: receipt.label,
    summary: receipt.summary,
    ...(receipt.hint ? { hint: receipt.hint } : {}),
    ...(receipt.details && receipt.details.length > 0 ? { details: receipt.details } : {}),
    ...(receipt.usage ? { usage: receipt.usage } : {}),
    status: receipt.status,
  };
}

export interface ComposerCommand {
  readonly id: string;
  /** Primary name including the leading slash. */
  readonly command: string;
  readonly aliases: readonly string[];
  readonly label: string;
  /** Shorter wording for the composer "+" menu; falls back to label. */
  readonly menuLabel?: string;
  readonly description: string;
  readonly keywords: string;
  readonly group: ComposerCommandGroup;
  readonly enabled: boolean;
  readonly reason?: string;
  readonly checked?: boolean;
  /** Whether the "+" menu lists this command. Goal, PPT and tool entries
   *  keep their dedicated menu rows and stay false here. */
  readonly addMenu: boolean;
  readonly run: (arg: string) => void;
}

export interface ComposerCommandsState {
  readonly isWork: boolean;
  readonly codeMode: CodeMode;
  readonly running: boolean;
  readonly compactAvailable: boolean;
  readonly goalAllowed: boolean;
  readonly model: string;
  readonly poolModel?: string;
  readonly workspace?: string;
  readonly contextUsed: number;
  readonly contextWindow: number;
  readonly permissionLevel: PermissionLevel;
  readonly permissionSource: 'settings' | 'conversation';
  readonly permissionPendingNextTurn?: boolean;
}

export interface ComposerCommandsActions {
  readonly openGoal?: () => void;
  readonly newSession?: () => void;
  readonly openModelPicker?: () => void;
  readonly openPermissionPicker?: () => void;
  readonly changePermission?: (level: PermissionLevel) => void;
  readonly compact?: () => void;
  readonly setCodeMode?: (mode: CodeMode) => void;
  readonly setTopMode?: (mode: TopLevelMode) => void;
  readonly openSettings?: () => void;
  readonly openTools?: (destination: ToolDestination) => void;
  readonly showHelp?: () => void;
  readonly record?: (receipt: ComposerCommandReceipt) => void;
}

export const CODE_MODE_LABELS: Readonly<Record<CodeMode, string>> = {
  agent: '执行',
  chat: '对话',
  plan: '计划',
  cognition: '偏好',
};


export interface ParsedComposerCommand {
  readonly token: string;
  readonly arg: string;
}

/** A line is a command only when its first token starts with `/`; otherwise it is a prompt. */
export function parseComposerCommand(text: string): ParsedComposerCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const match = /^(\/\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  return { token: match[1]!, arg: (match[2] ?? '').trim() };
}

export function findComposerCommand(
  commands: readonly ComposerCommand[],
  token: string,
): ComposerCommand | undefined {
  const normalized = token.toLowerCase();
  return commands.find(
    (command) => command.command === normalized || command.aliases.includes(normalized),
  );
}

export function commandMatchesQuery(command: ComposerCommand, query: string): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  const haystack = [
    command.command,
    ...command.aliases,
    command.label,
    command.menuLabel ?? '',
    command.description,
    command.keywords,
  ]
    .join(' ')
    .toLowerCase();
  return haystack.includes(normalized);
}

const PERMISSION_ALIASES: Readonly<Record<string, PermissionLevel>> = {
  readonly: 'read_only',
  'read-only': 'read_only',
  只读: 'read_only',
  ask: 'ask',
  每次审批: 'ask',
  'auto-edit': 'workspace_write',
  'workspace-write': 'workspace_write',
  autoedit: 'workspace_write',
  自动编辑: 'workspace_write',
  '自动编辑（推荐）': 'workspace_write',
  unrestricted: 'unrestricted',
  'full-auto': 'unrestricted',
  full: 'unrestricted',
  完全自动: 'unrestricted',
};

/** Accepts the canonical level id, common English aliases, or the Chinese label. */
export function resolvePermissionArgument(raw: string): PermissionLevel | null {
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  const exact = PERMISSION_LEVELS.find((level) => level.value === key);
  if (exact) return exact.value;
  return PERMISSION_ALIASES[key] ?? null;
}

export function formatTokenCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value < 1000) return String(Math.round(value));
  if (value < 1_000_000) {
    const thousands = value / 1000;
    return `${thousands >= 10 ? thousands.toFixed(0) : thousands.toFixed(1)}k`;
  }
  return `${(value / 1_000_000).toFixed(2)}M`;
}

function modeLabel(state: ComposerCommandsState): string {
  return state.isWork ? 'Work' : `Code · ${CODE_MODE_LABELS[state.codeMode]}`;
}

function modelLabel(state: ComposerCommandsState): string {
  return state.poolModel?.trim() || state.model?.trim() || '默认模型';
}

export function buildComposerCommands(
  state: ComposerCommandsState,
  actions: ComposerCommandsActions,
): readonly ComposerCommand[] {
  const switchCodeMode = (mode: CodeMode, command: string, label: string): void => {
    if (state.isWork) actions.setTopMode?.('code');
    actions.setCodeMode?.(mode);
    actions.record?.({
      command,
      label,
      summary: `已切换到${label}`,
      status: 'done',
      target: 'code',
    });
  };

  const commands: ComposerCommand[] = [
    {
      id: 'goal',
      command: '/goal',
      aliases: [],
      label: '开启持久化目标',
      description: '设定连续推进的长期目标 (/goal)',
      keywords: 'goal 目标 长期目标',
      group: 'session',
      enabled: state.goalAllowed && Boolean(actions.openGoal),
      reason: '当前模式暂不支持目标',
      addMenu: false,
      run: () => actions.openGoal?.(),
    },
    {
      id: 'new',
      command: '/new',
      aliases: [],
      label: '新建任务',
      menuLabel: '新建任务',
      description: '在当前工作区开启一个新对话',
      keywords: 'new session clear 新任务 新会话 新建',
      group: 'session',
      enabled: Boolean(actions.newSession),
      reason: '当前未接入新建任务',
      addMenu: true,
      run: () => actions.newSession?.(),
    },
    {
      id: 'plan',
      command: '/plan',
      aliases: [],
      label: '切换到计划模式',
      menuLabel: '计划模式',
      description: '先梳理方案，再执行修改',
      keywords: 'plan 计划 模式',
      group: 'mode',
      enabled: Boolean(actions.setCodeMode),
      reason: '当前未接入模式切换',
      checked: !state.isWork && state.codeMode === 'plan',
      addMenu: true,
      run: () => switchCodeMode('plan', '/plan', '计划模式'),
    },
    {
      id: 'agent',
      command: '/agent',
      aliases: [],
      label: '切换到执行模式',
      menuLabel: '执行模式',
      description: '自主读写文件并运行命令',
      keywords: 'agent 执行 模式',
      group: 'mode',
      enabled: Boolean(actions.setCodeMode),
      reason: '当前未接入模式切换',
      checked: !state.isWork && state.codeMode === 'agent',
      addMenu: true,
      run: () => switchCodeMode('agent', '/agent', '执行模式'),
    },
    {
      id: 'chat',
      command: '/chat',
      aliases: [],
      label: '切换到对话模式',
      menuLabel: '对话模式',
      description: '仅讨论思路，不修改文件',
      keywords: 'chat 对话 模式',
      group: 'mode',
      enabled: Boolean(actions.setCodeMode),
      reason: '当前未接入模式切换',
      checked: !state.isWork && state.codeMode === 'chat',
      addMenu: true,
      run: () => switchCodeMode('chat', '/chat', '对话模式'),
    },
    {
      id: 'cognition',
      command: '/cognition',
      aliases: ['/prefer'],
      label: '切换到偏好模式',
      menuLabel: '偏好模式',
      description: '说明你希望 Trylo 怎样与你协作',
      keywords: 'cognition prefer 偏好 协作 模式',
      group: 'mode',
      enabled: Boolean(actions.setCodeMode),
      reason: '当前未接入模式切换',
      checked: !state.isWork && state.codeMode === 'cognition',
      addMenu: true,
      run: () => switchCodeMode('cognition', '/cognition', '偏好模式'),
    },
    {
      id: 'compact',
      command: '/compact',
      aliases: [],
      label: '压缩上下文',
      menuLabel: '压缩上下文',
      description: '整理当前会话上下文窗口',
      keywords: 'compact context 压缩 上下文',
      group: 'context',
      enabled: !state.running && state.compactAvailable && Boolean(actions.compact),
      reason: state.running ? '任务运行中暂不可压缩' : '当前无活跃对话进程可压缩',
      addMenu: true,
      run: () => {
        actions.compact?.();
        actions.record?.({
          command: '/compact',
          label: '压缩上下文',
          summary: '已请求压缩当前上下文',
          status: 'info',
        });
      },
    },
    {
      id: 'model',
      command: '/model',
      aliases: [],
      label: '切换模型与推理',
      menuLabel: '模型与推理',
      description: '选择模型、推理档位与运行方式',
      keywords: 'model reasoning effort 模型 推理 档位 算力池',
      group: 'context',
      enabled: Boolean(actions.openModelPicker),
      reason: '当前未接入模型切换',
      addMenu: true,
      run: () => {
        actions.openModelPicker?.();
        actions.record?.({
          command: '/model',
          label: '模型与推理',
          summary: '已打开模型与推理面板',
          status: 'info',
        });
      },
    },
    {
      id: 'permissions',
      command: '/permissions',
      aliases: ['/permission', '/approvals'],
      label: '切换权限档位',
      menuLabel: '权限档位',
      description: '查看或切换当前会话的操作权限',
      keywords: 'permission permissions approvals 权限 审批 只读 自动编辑 完全自动',
      group: 'context',
      enabled: Boolean(actions.openPermissionPicker || actions.changePermission),
      reason: '当前未接入权限切换',
      addMenu: true,
      run: (arg) => {
        const requested = arg.trim();
        if (!requested) {
          actions.openPermissionPicker?.();
          actions.record?.({
            command: '/permissions',
            label: '权限档位',
            summary: '已打开权限档位面板',
            status: 'info',
          });
          return;
        }
        const level = resolvePermissionArgument(requested);
        if (!level) {
          actions.record?.({
            command: '/permissions',
            argument: requested,
            label: '权限档位',
            summary: `未知的权限档位：${requested}`,
            hint: `可用值：${PERMISSION_LEVELS.map((item) => `${item.value}（${item.shortLabel}）`).join('、')}`,
            status: 'error',
          });
          return;
        }
        const permission = describeLevel(level);
        actions.changePermission?.(level);
        actions.record?.({
          command: '/permissions',
          argument: requested,
          label: '权限档位',
          summary: `权限已切换为「${permission.label}」`,
          ...(state.permissionPendingNextTurn ? { hint: '当前任务结束后生效' } : {}),
          status: 'done',
        });
      },
    },
    {
      id: 'work',
      command: '/work',
      aliases: [],
      label: '切换到 Work 模式',
      menuLabel: '切换到 Work',
      description: '进入文档、表格与成果工作台',
      keywords: 'work 工作 模式 文档 表格',
      group: 'mode',
      enabled: Boolean(actions.setTopMode),
      reason: '当前未接入模式切换',
      checked: state.isWork,
      addMenu: !state.isWork,
      run: () => {
        actions.setTopMode?.('work');
        actions.record?.({
          command: '/work',
          label: 'Work 模式',
          summary: '已切换到 Work 模式',
          status: 'done',
          target: 'work',
        });
      },
    },
    {
      id: 'code',
      command: '/code',
      aliases: [],
      label: '切换到 Code 模式',
      menuLabel: '切换到 Code',
      description: '进入代码编辑与终端工作台',
      keywords: 'code 代码 模式',
      group: 'mode',
      enabled: Boolean(actions.setTopMode),
      reason: '当前未接入模式切换',
      checked: !state.isWork,
      addMenu: state.isWork,
      run: () => {
        actions.setTopMode?.('code');
        actions.record?.({
          command: '/code',
          label: 'Code 模式',
          summary: '已切换到 Code 模式',
          status: 'done',
          target: 'code',
        });
      },
    },

    {
      id: 'settings',
      command: '/settings',
      aliases: [],
      label: '打开设置',
      menuLabel: '打开设置',
      description: '打开设置面板：模型连接、工具与外观',
      keywords: 'settings config preferences 设置 配置 连接 外观',
      group: 'settings',
      enabled: Boolean(actions.openSettings),
      reason: '当前未接入设置面板',
      addMenu: true,
      run: () => {
        actions.openSettings?.();
        actions.record?.({
          command: '/settings',
          label: '设置',
          summary: '已打开设置面板',
          status: 'info',
        });
      },
    },
    {
      id: 'tools',
      command: '/tools',
      aliases: [],
      label: '我的工具',
      description: '打开已创建与已学习的工具库',
      keywords: 'tools tool 工具 工具库',
      group: 'tools',
      enabled: Boolean(actions.openTools),
      reason: '当前未接入工具库',
      addMenu: false,
      run: () => {
        actions.openTools?.('production');
        actions.record?.({
          command: '/tools',
          label: '我的工具',
          summary: '已打开我的工具库',
          status: 'info',
        });
      },
    },
    {
      id: 'packages',
      command: '/packages',
      aliases: [],
      label: '可安装工具',
      description: '浏览和安装工具包',
      keywords: 'packages install tool 安装 工具包 扩展',
      group: 'tools',
      enabled: Boolean(actions.openTools),
      reason: '当前未接入工具库',
      addMenu: false,
      run: () => {
        actions.openTools?.('packages');
        actions.record?.({
          command: '/packages',
          label: '可安装工具',
          summary: '已打开可安装工具列表',
          status: 'info',
        });
      },
    },
    {
      id: 'status',
      command: '/status',
      aliases: [],
      label: '查看会话状态',
      menuLabel: '会话状态',
      description: '查看当前模式、模型、权限与上下文',
      keywords: 'status info 状态 会话 信息',
      group: 'info',
      enabled: Boolean(actions.record),
      reason: '当前无可展示的状态',
      addMenu: true,
      run: () => {
        const permission = describeLevel(state.permissionLevel);
        const total = state.contextWindow;
        const used = Math.max(0, state.contextUsed);
        const percent = total > 0
          ? Math.max(0, Math.min(100, Math.round((used / total) * 100)))
          : 0;
        actions.record?.({
          command: '/status',
          label: '会话状态',
          summary: '',
          details: [
            { label: '模式', value: modeLabel(state) },
            { label: '模型', value: modelLabel(state) },
            {
              label: '权限',
              value: `${permission.label}${state.permissionSource === 'conversation' ? '（本会话）' : ''}`,
            },
            ...(total <= 0
              ? [{ label: '上下文', value: `${formatTokenCount(used)} tokens（窗口未知）` }]
              : []),
            ...(state.workspace ? [{ label: '工作区', value: state.workspace }] : []),
          ],
          ...(total > 0 ? { usage: { used, total, percent } } : {}),
          status: 'info',
        });
      },
    },
    {
      id: 'usage',
      command: '/usage',
      aliases: ['/context', '/cost'],
      label: '查看上下文用量',
      menuLabel: '上下文用量',
      description: '查看当前上下文窗口用量',
      keywords: 'usage context cost tokens 用量 上下文 token',
      group: 'info',
      enabled: Boolean(actions.record),
      reason: '当前无可展示的用量',
      addMenu: true,
      run: () => {
        const total = state.contextWindow;
        const used = Math.max(0, state.contextUsed);
        const percent = total > 0
          ? Math.max(0, Math.min(100, Math.round((used / total) * 100)))
          : 0;
        actions.record?.({
          command: '/usage',
          label: '上下文用量',
          summary: total > 0
            ? `${formatTokenCount(used)} / ${formatTokenCount(total)} tokens（${percent}%）`
            : `${formatTokenCount(used)} tokens（窗口未知）`,
          ...(total > 0
            ? { usage: { used, total, percent } }
            : { hint: '当前会话未提供上下文窗口大小' }),
          status: 'info',
        });
      },
    },
    {
      id: 'help',
      command: '/help',
      aliases: ['/?'],
      label: '查看全部指令',
      description: '列出所有可用的斜杠指令',
      keywords: 'help commands 帮助 指令 命令',
      group: 'info',
      enabled: Boolean(actions.showHelp),
      reason: '当前未接入指令列表',
      addMenu: false,
      run: () => actions.showHelp?.(),
    },
  ];

  return commands;
}