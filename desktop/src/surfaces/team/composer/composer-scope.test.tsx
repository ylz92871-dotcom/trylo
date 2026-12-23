import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, expect, it, vi } from 'vitest';
import { SurfaceHost } from '../../SurfaceHost';
import type { CollaborationViewScope } from '../../use-collaboration-surface';
import { FIXTURE_FROZEN_PROFILE } from '../team-fixture';
import { resetComposerDraftForTests, teamComposerFor } from './composer-draft';

afterEach(() => {
  cleanup();
  resetComposerDraftForTests();
});

const original: CollaborationViewScope = { workspaceKey: 'project', mode: 'code', conversationId: 'a' };
const goal = '逐条核对文档\n' + '保留原始证据。'.repeat(40) + '\n最后汇报中文结果 🚀';

function host(scope: CollaborationViewScope, onStartTeam = vi.fn(), surface: 'person' | 'team' = 'team') {
  const profile = { ...FIXTURE_FROZEN_PROFILE, title: '文档核对', origin: 'builtin' as const, surface: scope.mode };
  return <SurfaceHost collaborationSurface={surface} composerScope={scope} personView={<p>主对话</p>}
    teamRun={null} onSelectTeamSeat={() => {}} composerLive templateProfiles={[profile]} lastPrompt={goal}
    canSuggest onSuggest={() => teamComposerFor(scope).open(profile, goal)} onStartTeam={onStartTeam} />;
}

function goalInput() {
  return screen.getByPlaceholderText('这场团队要完成什么');
}

it.each(['code', 'work'] as const)('keeps a long multiline %s goal intact through template, suggestion and edit', async mode => {
  const start = vi.fn();
  render(host({ ...original, mode }, start));
  fireEvent.click(screen.getByText('文档核对'));
  expect(goalInput()).toHaveValue(goal);
  fireEvent.click(screen.getByRole('button', { name: '返回' }));
  fireEvent.click(screen.getByRole('button', { name: '用刚才那句话组一组' }));
  expect(goalInput()).toHaveValue(goal);
  expect(start).not.toHaveBeenCalled();
  const edited = goal + '\n补充最后一条要求';
  fireEvent.change(screen.getByRole('textbox', { name: '目标' }), { target: { value: edited } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '开始' })); });
  expect(start).toHaveBeenCalledWith(edited);
});

it.each([{ workspaceKey: 'other' }, { conversationId: 'b' }, { mode: 'work' as const }])(
  'isolates team drafts across %j and restores the original after Person and Team switches', async patch => {
    const startA = vi.fn();
    const startB = vi.fn();
    const other = { ...original, ...patch };
    const view = render(host(original, startA));
    fireEvent.click(screen.getByText('文档核对'));
    fireEvent.change(goalInput(), { target: { value: '项目 A 的私有草稿' } });
    fireEvent.click(screen.getByRole('button', { name: '另存为' }));
    fireEvent.change(screen.getByPlaceholderText('模板名称'), { target: { value: '只属于 A' } });
    view.rerender(host(other, startB));
    expect(screen.queryByDisplayValue('项目 A 的私有草稿')).toBeNull();
    expect(screen.queryByDisplayValue('只属于 A')).toBeNull();
    fireEvent.click(screen.getByText('文档核对'));
    fireEvent.change(goalInput(), { target: { value: '任务 B' } });
    view.rerender(host(original, startA, 'person'));
    view.rerender(host(original, startA));
    expect(goalInput()).toHaveValue('项目 A 的私有草稿');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '开始' })); });
    expect(startA).toHaveBeenCalledWith('项目 A 的私有草稿');
    expect(startB).not.toHaveBeenCalled();
    view.rerender(host(other, startB));
    expect(goalInput()).toHaveValue('任务 B');
  },
);

it('keeps a pending launch local and reports a late failure only on its original draft', async () => {
  let reject!: (reason: Error) => void;
  const start = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
  const other = { ...original, conversationId: 'b' };
  const view = render(host(original, start));
  fireEvent.click(screen.getByText('文档核对'));
  fireEvent.click(screen.getByRole('button', { name: '开始' }));
  view.rerender(host(other));
  fireEvent.click(screen.getByText('文档核对'));
  expect(screen.getByRole('button', { name: '开始' })).toBeEnabled();
  view.rerender(host(original, start));
  expect(screen.getByRole('button', { name: '开始' })).toBeDisabled();
  view.rerender(host(other));
  await act(async () => { reject(new Error('原任务启动失败')); });
  expect(screen.queryByText('原任务启动失败')).toBeNull();
  view.rerender(host(original, start));
  expect(screen.getByRole('alert')).toHaveTextContent('原任务启动失败');
  expect(screen.getByRole('button', { name: '开始' })).toBeEnabled();
});
