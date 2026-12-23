import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastHost } from '../feedback/ToastHost';
import { clearToasts } from '../feedback/toast-store';
import { InputBar, type InputBarProps } from './InputBar';

const platform = vi.hoisted(() => ({
  models: [{ id: 'pool-model', chat: true, pool: 'free', remaining: 1000 }],
  message: '',
  loading: false,
}));
vi.mock('../../account/use-platform-models', () => ({ usePlatformModels: () => platform }));

function props(overrides: Partial<InputBarProps> = {}): InputBarProps {
  return {
    codeMode: 'agent',
    onCodeModeChange: vi.fn(),
    onSend: vi.fn(),
    text: '',
    onTextChange: vi.fn(),
    messages: [],
    running: false,
    contextUsed: 30_000,
    contextWindow: 200_000,
    model: 'test-model',
    attachments: [],
    onAddAttachment: vi.fn(),
    onRemoveAttachment: vi.fn(),
    onCompact: vi.fn(),
    activeProcessId: null,
    permissionLevel: 'workspace_write',
    permissionSource: 'settings',
    onPermissionLevelChange: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => clearToasts());
afterEach(() => clearToasts());

describe('composer slash command wiring', () => {
  it.each(['code', 'work'] as const)('runs /plan on Enter in %s without sending a prompt', conversationKind => {
    const onCodeModeChange = vi.fn();
    const onTopModeChange = vi.fn();
    const onTextChange = vi.fn();
    const onSend = vi.fn();
    const onCommandReceipt = vi.fn();
    render(<InputBar {...props({
      conversationKind,
      text: '/plan',
      onCodeModeChange,
      onTopModeChange,
      onTextChange,
      onSend,
      onCommandReceipt,
    })} />);

    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'Enter' });

    expect(onTextChange).toHaveBeenCalledWith('');
    expect(onCodeModeChange).toHaveBeenCalledWith('plan');
    if (conversationKind === 'work') expect(onTopModeChange).toHaveBeenCalledWith('code');
    else expect(onTopModeChange).not.toHaveBeenCalled();
    expect(onCommandReceipt).toHaveBeenCalledWith(expect.objectContaining({
      command: '/plan',
      label: '计划模式',
      summary: '已切换到计划模式',
      status: 'done',
      target: 'code',
    }));
    expect(onSend).not.toHaveBeenCalled();
  });

  it.each(['code', 'work'] as const)('runs /new, /settings and /tools in %s', conversationKind => {
    const onNewSession = vi.fn();
    const onOpenSettings = vi.fn();
    const onOpenTools = vi.fn();
    const onTextChange = vi.fn();
    const onSend = vi.fn();
    const onCommandReceipt = vi.fn();
    for (const text of ['/new', '/settings', '/tools', '/packages']) {
      const view = render(<InputBar {...props({
        conversationKind, text, onNewSession, onOpenSettings, onOpenTools, onTextChange, onSend, onCommandReceipt,
      })} />);
      fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'Enter' });
      view.unmount();
    }
    expect(onNewSession).toHaveBeenCalledOnce();
    expect(onOpenSettings).toHaveBeenCalledOnce();
    expect(onOpenTools).toHaveBeenNthCalledWith(1, 'production');
    expect(onOpenTools).toHaveBeenNthCalledWith(2, 'packages');
    expect(onCommandReceipt.mock.calls.map(([receipt]) => receipt.command)).toEqual([
      '/settings', '/tools', '/packages',
    ]);
    expect(onTextChange).toHaveBeenCalledWith('');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('opens the model picker from /model and records the command', async () => {
    const onSelectPool = vi.fn();
    const onCommandReceipt = vi.fn();
    render(<InputBar {...props({ text: '/model', onSelectPool, onCommandReceipt })} />);

    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'Enter' });

    expect(await screen.findByRole('listbox', { name: 'Select model' })).toBeTruthy();
    expect(onCommandReceipt).toHaveBeenCalledWith(expect.objectContaining({
      command: '/model',
      summary: '已打开模型与推理面板',
    }));
  });

  it('opens the permission picker from /permissions and applies an argument directly', async () => {
    const onPermissionLevelChange = vi.fn();
    const onCommandReceipt = vi.fn();
    const view = render(<InputBar {...props({
      text: '/permissions',
      onPermissionLevelChange,
      onSelectPool: vi.fn(),
      onCommandReceipt,
    })} />);
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'Enter' });
    expect(await screen.findByRole('listbox', { name: '会话权限' })).toBeTruthy();
    expect(onPermissionLevelChange).not.toHaveBeenCalled();
    expect(onCommandReceipt).toHaveBeenLastCalledWith(expect.objectContaining({
      command: '/permissions',
      summary: '已打开权限档位面板',
    }));
    view.unmount();

    const onTextChange = vi.fn();
    render(<InputBar {...props({
      text: '/permissions read_only',
      onPermissionLevelChange,
      onTextChange,
      onCommandReceipt,
    })} />);
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'Enter' });
    expect(onPermissionLevelChange).toHaveBeenCalledWith('read_only');
    expect(onTextChange).toHaveBeenCalledWith('');
    expect(onCommandReceipt).toHaveBeenLastCalledWith(expect.objectContaining({
      command: '/permissions',
      argument: 'read_only',
      summary: '权限已切换为「只读」',
      status: 'done',
    }));
  });

  it('reports /status and /usage as structured receipts without sending a prompt', () => {
    const onSend = vi.fn();
    const onCommandReceipt = vi.fn();
    const view = render(<InputBar {...props({ text: '/status', onSend, onCommandReceipt })} />);
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'Enter' });
    expect(onCommandReceipt).toHaveBeenLastCalledWith(expect.objectContaining({
      command: '/status',
      details: expect.arrayContaining([
        { label: '模型', value: 'test-model' },
        { label: '权限', value: '自动编辑（推荐）' },
      ]),
    }));
    expect(onSend).not.toHaveBeenCalled();
    view.unmount();

    render(<InputBar {...props({ text: '/context', onSend, onCommandReceipt })} />);
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'Enter' });
    expect(onCommandReceipt).toHaveBeenLastCalledWith(expect.objectContaining({
      command: '/usage',
      summary: '30k / 200k tokens（15%）',
      usage: { used: 30_000, total: 200_000, percent: 15 },
    }));
    expect(onSend).not.toHaveBeenCalled();
  });

  it('falls back to a toast for command feedback when no transcript sink is wired', async () => {
    const onSend = vi.fn();
    render(<><InputBar {...props({ text: '/status', onSend })} /><ToastHost /></>);
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'Enter' });
    expect(await screen.findByText('会话状态')).toBeTruthy();
    expect(screen.getByText(/模型 test-model/)).toBeTruthy();
    expect(screen.getByText(/权限 自动编辑/)).toBeTruthy();
    expect(onSend).not.toHaveBeenCalled();
  });

  it('blocks a disabled /compact and records the reason instead of sending it', () => {
    const onSend = vi.fn();
    const onTextChange = vi.fn();
    const onCommandReceipt = vi.fn();
    render(<InputBar {...props({ text: '/compact', running: true, onSend, onTextChange, onCommandReceipt })} />);

    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'Enter' });

    expect(onTextChange).toHaveBeenCalledWith('');
    expect(onCommandReceipt).toHaveBeenCalledWith(expect.objectContaining({
      command: '/compact',
      summary: '当前不可用',
      hint: '任务运行中暂不可压缩',
      status: 'error',
    }));
    expect(onSend).not.toHaveBeenCalled();
  });

  it('opens the complete slash list from /help', async () => {
    function Harness(): ReactElement {
      const [text, setText] = useState('/help');
      return <InputBar {...props({ text, onTextChange: setText })} />;
    }
    render(<Harness />);

    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'Enter' });

    await waitFor(() => expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).value).toBe('/'));
    expect(await screen.findByRole('option', { name: /\/model/ })).toBeTruthy();
  });

  it('lists the added commands in the plus menu and runs them', () => {
    const onCodeModeChange = vi.fn();
    const onOpenTools = vi.fn();
    const onCommandReceipt = vi.fn();
    render(<InputBar {...props({ onCodeModeChange, onOpenTools, onNewSession: vi.fn(), onCommandReceipt })} />);

    fireEvent.click(screen.getByRole('button', { name: '添加和设置' }));
    for (const name of [/新建任务/, /计划模式/, /模型与推理/, /权限档位/, /会话状态/, /打开设置/, /我的工具/, /可安装工具/]) {
      expect(screen.getByRole('menuitem', { name })).toBeTruthy();
    }
    fireEvent.click(screen.getByRole('menuitem', { name: /计划模式/ }));
    expect(onCodeModeChange).toHaveBeenCalledWith('plan');
    expect(onCommandReceipt).toHaveBeenCalledWith(expect.objectContaining({
      command: '/plan',
      summary: '已切换到计划模式',
    }));
    expect(screen.queryByRole('menu')).toBeNull();
  });
});