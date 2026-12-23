import { describe, expect, it, vi } from 'vitest';
import {
  buildComposerCommands,
  commandMatchesQuery,
  findComposerCommand,
  formatTokenCount,
  parseComposerCommand,
  resolvePermissionArgument,
  type ComposerCommandsActions,
  type ComposerCommandsState,
} from './composer-commands';

function state(overrides: Partial<ComposerCommandsState> = {}): ComposerCommandsState {
  return {
    isWork: false,
    codeMode: 'agent',
    running: false,
    compactAvailable: true,
    goalAllowed: true,
    model: 'test-model',
    workspace: 'D:\\work',
    contextUsed: 30_000,
    contextWindow: 200_000,
    permissionLevel: 'workspace_write',
    permissionSource: 'settings',
    ...overrides,
  };
}

function actions(overrides: Partial<ComposerCommandsActions> = {}): ComposerCommandsActions {
  return {
    openGoal: vi.fn(),
    newSession: vi.fn(),
    openModelPicker: vi.fn(),
    openPermissionPicker: vi.fn(),
    changePermission: vi.fn(),
    compact: vi.fn(),
    setCodeMode: vi.fn(),
    setTopMode: vi.fn(),
    openSettings: vi.fn(),
    openTools: vi.fn(),
    showHelp: vi.fn(),
    record: vi.fn(),
    ...overrides,
  };
}

function command(commands: ReturnType<typeof buildComposerCommands>, id: string) {
  const found = commands.find((item) => item.id === id);
  if (!found) throw new Error(`missing command ${id}`);
  return found;
}

describe('composer command parsing', () => {
  it('parses a command token and optional argument from the whole draft', () => {
    expect(parseComposerCommand('  /permissions read_only  ')).toEqual({
      token: '/permissions',
      arg: 'read_only',
    });
    expect(parseComposerCommand('/plan')).toEqual({ token: '/plan', arg: '' });
    expect(parseComposerCommand('please /plan the fix')).toBeNull();
    expect(parseComposerCommand('/etc/hosts 里的配置')).toEqual({ token: '/etc/hosts', arg: '里的配置' });
  });

  it('finds primary names and aliases case-insensitively', () => {
    const commands = buildComposerCommands(state(), actions());
    expect(findComposerCommand(commands, '/PLAN')?.id).toBe('plan');
    expect(findComposerCommand(commands, '/permission')?.id).toBe('permissions');
    expect(findComposerCommand(commands, '/approvals')?.id).toBe('permissions');
    expect(findComposerCommand(commands, '/context')?.id).toBe('usage');
    expect(findComposerCommand(commands, '/unknown')).toBeUndefined();
  });

  it('filters slash suggestions by aliases, labels and keywords', () => {
    const commands = buildComposerCommands(state(), actions());
    const permissions = command(commands, 'permissions');
    expect(commandMatchesQuery(permissions, 'approvals')).toBe(true);
    expect(commandMatchesQuery(permissions, '审批')).toBe(true);
    expect(commandMatchesQuery(permissions, 'model')).toBe(false);
  });

  it('accepts canonical values, English aliases and Chinese labels for permissions', () => {
    expect(resolvePermissionArgument('read_only')).toBe('read_only');
    expect(resolvePermissionArgument('fully-auto')).toBeNull();
    expect(resolvePermissionArgument('full-auto')).toBe('unrestricted');
    expect(resolvePermissionArgument('只读')).toBe('read_only');
    expect(resolvePermissionArgument('自动编辑')).toBe('workspace_write');
    expect(resolvePermissionArgument('完全自动')).toBe('unrestricted');
  });

  it('formats token counts compactly', () => {
    expect(formatTokenCount(900)).toBe('900');
    expect(formatTokenCount(1_200)).toBe('1.2k');
    expect(formatTokenCount(30_000)).toBe('30k');
    expect(formatTokenCount(1_250_000)).toBe('1.25M');
  });
});

describe('composer command catalog', () => {
  it('exposes session, mode, permission, settings, tool and info commands', () => {
    const commands = buildComposerCommands(state(), actions());
    expect(commands.map((item) => item.command)).toEqual([
      '/goal', '/new', '/plan', '/agent', '/chat', '/cognition', '/compact',
      '/model', '/permissions', '/work', '/code',
      '/settings', '/tools', '/packages', '/status', '/usage', '/help',
    ]);
    expect(command(commands, 'plan').enabled).toBe(true);
    expect(command(commands, 'permissions').enabled).toBe(true);
    expect(command(commands, 'settings').enabled).toBe(true);
    expect(command(commands, 'status').enabled).toBe(true);
  });

  it('switches Code modes and leaves Work for a Code mode', () => {
    const codeActions = actions();
    command(buildComposerCommands(state(), codeActions), 'plan').run('');
    expect(codeActions.setTopMode).not.toHaveBeenCalled();
    expect(codeActions.setCodeMode).toHaveBeenCalledWith('plan');

    const workActions = actions();
    command(buildComposerCommands(state({ isWork: true }), workActions), 'agent').run('');
    expect(workActions.setTopMode).toHaveBeenCalledWith('code');
    expect(workActions.setCodeMode).toHaveBeenCalledWith('agent');
  });

  it('shows only the mode you can switch to in the add menu', () => {
    const code = buildComposerCommands(state(), actions());
    expect(command(code, 'code').addMenu).toBe(false);
    expect(command(code, 'work').addMenu).toBe(true);

    const work = buildComposerCommands(state({ isWork: true }), actions());
    expect(command(work, 'work').addMenu).toBe(false);
    expect(command(work, 'code').addMenu).toBe(true);
  });

  it('disables compact while running and explains why', () => {
    const compact = command(buildComposerCommands(state({ running: true }), actions()), 'compact');
    expect(compact.enabled).toBe(false);
    expect(compact.reason).toBe('任务运行中暂不可压缩');
  });

  it('opens the permission picker without an argument and applies a valid level with one', () => {
    const permissionActions = actions();
    const permissions = command(buildComposerCommands(state(), permissionActions), 'permissions');

    permissions.run('');
    expect(permissionActions.openPermissionPicker).toHaveBeenCalledOnce();
    expect(permissionActions.changePermission).not.toHaveBeenCalled();
    expect(permissionActions.record).toHaveBeenLastCalledWith(expect.objectContaining({
      command: '/permissions',
      summary: '已打开权限档位面板',
      status: 'info',
    }));

    permissions.run('完全自动');
    expect(permissionActions.changePermission).toHaveBeenCalledWith('unrestricted');
    expect(permissionActions.record).toHaveBeenLastCalledWith(expect.objectContaining({
      command: '/permissions',
      argument: '完全自动',
      summary: '权限已切换为「完全自动」',
      status: 'done',
    }));
  });

  it('reports an unknown permission argument without changing permissions', () => {
    const permissionActions = actions();
    const permissions = command(buildComposerCommands(state(), permissionActions), 'permissions');

    permissions.run('root');
    expect(permissionActions.changePermission).not.toHaveBeenCalled();
    expect(permissionActions.record).toHaveBeenLastCalledWith(expect.objectContaining({
      command: '/permissions',
      argument: 'root',
      status: 'error',
      summary: '未知的权限档位：root',
      hint: expect.stringContaining('read_only（只读）'),
    }));
  });

  it('reports session status and context usage as structured transcript receipts', () => {
    const infoActions = actions();
    const commands = buildComposerCommands(state({ model: 'qwen', poolModel: 'pool-model' }), infoActions);
    command(commands, 'status').run('');
    expect(infoActions.record).toHaveBeenLastCalledWith(expect.objectContaining({
      command: '/status',
      label: '会话状态',
      details: expect.arrayContaining([
        { label: '模型', value: 'pool-model' },
        { label: '权限', value: '自动编辑（推荐）' },
        { label: '工作区', value: 'D:\\work' },
      ]),
      usage: { used: 30_000, total: 200_000, percent: 15 },
    }));
    command(commands, 'usage').run('');
    expect(infoActions.record).toHaveBeenLastCalledWith(expect.objectContaining({
      command: '/usage',
      label: '上下文用量',
      summary: '30k / 200k tokens（15%）',
      usage: { used: 30_000, total: 200_000, percent: 15 },
    }));
  });

  it('records mode, model and compact commands in the transcript', () => {
    const recorded = actions();
    const commands = buildComposerCommands(state(), recorded);
    command(commands, 'plan').run('');
    expect(recorded.record).toHaveBeenLastCalledWith(expect.objectContaining({
      command: '/plan', label: '计划模式', summary: '已切换到计划模式', status: 'done', target: 'code',
    }));
    command(commands, 'work').run('');
    expect(recorded.record).toHaveBeenLastCalledWith(expect.objectContaining({
      command: '/work', summary: '已切换到 Work 模式', target: 'work',
    }));
    command(commands, 'compact').run('');
    expect(recorded.record).toHaveBeenLastCalledWith(expect.objectContaining({
      command: '/compact', summary: '已请求压缩当前上下文', status: 'info',
    }));
    command(commands, 'model').run('');
    expect(recorded.record).toHaveBeenLastCalledWith(expect.objectContaining({
      command: '/model', summary: '已打开模型与推理面板', status: 'info',
    }));

  });

  it('routes tool commands to the matching tool library destination', () => {
    const toolActions = actions();
    const commands = buildComposerCommands(state(), toolActions);
    command(commands, 'tools').run('');
    command(commands, 'packages').run('');
    expect(toolActions.openTools).toHaveBeenNthCalledWith(1, 'production');
    expect(toolActions.openTools).toHaveBeenNthCalledWith(2, 'packages');
  });
});