// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsModal } from '../components/app-shell/SettingsModal';
import { ensureV1Connection } from '../host-adapter/trylo-v1-connection';
import { settingsForCodeRun } from '../runtime/conversation-run-supervisor';
import { sendWorkChat } from '../work-chat/work-chat-adapter';
import { loadSettings, settingsDefaults, tryloHomeEnv } from './settings-store';
import type { FilePath } from '../host-adapter/types';

vi.mock('../components/app-shell/AppearanceSettings', () => ({ AppearanceSettings: () => null }));
vi.mock('../components/app-shell/WorkToolsSettings', () => ({ WorkToolsSettings: () => null }));
vi.mock('../components/app-shell/SkillsModal', () => ({ SkillsModal: () => null }));
vi.mock('../account/use-platform-models', () => ({
  usePlatformModels: () => ({ models: [], message: '', loading: false }),
}));

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe('Trylo storage location setting (Code & Work shared)', () => {
  it('persists custom tryloHome from SettingsModal, propagates to Code/Work settingsForCodeRun, and exports TRYLO_HOME env', async () => {
    const onSave = vi.fn();
    render(
      <SettingsModal
        open
        initial={settingsDefaults}
        initialTab="behavior"
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );

    const input = screen.getByLabelText('会话与数据存储目录') as HTMLInputElement;
    expect(input.value).toBe('');

    fireEvent.change(input, { target: { value: '  D:\\TryloData  ' } });
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));

    const saved = loadSettings();
    expect(saved.tryloHome).toBe('D:\\TryloData');
    expect(tryloHomeEnv(saved.tryloHome)).toEqual({ TRYLO_HOME: 'D:\\TryloData' });

    const runSettings = settingsForCodeRun(saved, 'D:/fixture' as FilePath);
    expect(runSettings.tryloHome).toBe('D:\\TryloData');

    const env = await ensureV1Connection(
      { ...runSettings, apiKey: 'TEST_KEY', providerId: 'openai-compatible' },
      { providerId: 'openai-compatible' },
    );
    expect(env.TRYLO_HOME).toBe('D:\\TryloData');

    const runCode = vi.fn().mockResolvedValue(undefined);
    await sendWorkChat(
      { runCode },
      {
        projectKey: 'p',
        conversationId: 'c',
        text: 'hello',
        settings: runSettings,
        permissionLevel: 'workspace_write',
        priorMessages: [],
        onEvents: vi.fn(),
      },
    );
    expect(runCode).toHaveBeenCalledWith(
      'p',
      'c',
      expect.objectContaining({
        surface: 'work',
        settings: expect.objectContaining({ tryloHome: 'D:\\TryloData' }),
      }),
    );
  });

  it('clears back to system default via the reset button and omits TRYLO_HOME', async () => {
    const initial = { ...settingsDefaults, tryloHome: 'D:\\TryloData' };
    render(
      <SettingsModal
        open
        initial={initial}
        initialTab="behavior"
        onSave={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const resetBtn = screen.getByRole('button', { name: '恢复默认' });
    expect(resetBtn).not.toBeDisabled();
    fireEvent.click(resetBtn);
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));

    const saved = loadSettings();
    expect(saved.tryloHome).toBe('');
    expect(tryloHomeEnv(saved.tryloHome)).toEqual({});

    const runSettings = settingsForCodeRun(saved, 'D:/fixture' as FilePath);
    expect(runSettings.tryloHome).toBeUndefined();

    const env = await ensureV1Connection(
      { ...runSettings, apiKey: 'TEST_KEY', providerId: 'openai-compatible' },
      { providerId: 'openai-compatible' },
    );
    expect(env).not.toHaveProperty('TRYLO_HOME');
  });
});
