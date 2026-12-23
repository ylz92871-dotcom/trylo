import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import { TeamSurface } from './TeamSurface';
import { resetComposerDraftForTests } from './composer/composer-draft';
import { FIXTURE_FROZEN_PROFILE, FIXTURE_TEAM_RUN } from './team-fixture';
import { emptyTeamRun } from './team-store';
import type { TeamProfile } from './team-profile-types';
import type { TeamRun } from './team-types';

afterEach(() => {
  cleanup();
  resetComposerDraftForTests();
});

function runWith(overrides: Partial<TeamRun>): TeamRun {
  return { ...FIXTURE_TEAM_RUN, ...overrides };
}

function terminalRun(id: string): TeamRun {
  return emptyTeamRun({
    id,
    workspaceId: 'ws',
    personConversationId: 'conv',
    status: 'completed',
    summary: { title: 'T', goal: 'g', oneLiner: '跑完的团队' },
    frozenProfile: FIXTURE_FROZEN_PROFILE,
    seats: [
      { id: 's1', seat: 'worker', status: 'completed', summary: '完成' },
    ],
  });
}

describe('surfaces/team/TeamSurface (Foundation spec §10.3 / §10.5)', () => {
  it.each(['completed', 'failed', 'cancelled'] as const)('displays %s history that loads after the team view has mounted', status => {
    const { rerender } = render(<TeamSurface run={null} onSelectSeat={() => {}} />);
    const run = { ...terminalRun(`restored-${status}`), status };
    rerender(<TeamSurface run={run} onSelectSeat={() => {}} />);
    expect(screen.getByRole('tab', { name: '事件流' })).toBeTruthy();
    fireEvent.click(screen.getByLabelText('查看所有成员及当前任务'));
    expect(screen.getByRole('button', { name: '新团队' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '停止' })).toBeNull();
  });

  it('no run → the light idle with template rows, no LandingSurface hero', () => {
    render(<TeamSurface run={null} onSelectSeat={() => {}} />);
    expect(screen.getByText(/在设置里打开 Team|选一个模板/)).toBeTruthy();
    expect(screen.getByText('实现小改动')).toBeTruthy();
    expect(screen.getByText('只审不写')).toBeTruthy();
    // Landing empty + fixture CTA are gone for good.
    expect(screen.queryByRole('button', { name: '加载示例' })).toBeNull();
    expect(screen.queryByRole('button', { name: '回到 Person' })).toBeNull();
  });

  it('flags off ⇒ no dead 开始 button, templates stay visible', () => {
    render(<TeamSurface run={null} onSelectSeat={() => {}} />);
    expect(screen.queryByRole('button', { name: '开始' })).toBeNull();
    expect(screen.getByText(/在设置里打开 Team/)).toBeTruthy();
  });

  it('composerLive + last prompt ⇒ 用刚才那句话组一组', () => {
    const onSuggest = vi.fn();
    render(
      <TeamSurface
        run={null}
        onSelectSeat={() => {}}
        onSuggest={onSuggest}
        canSuggest
        composerLive
        lastPrompt="把登录页收口"
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '用刚才那句话组一组' }));
    expect(onSuggest).toHaveBeenCalled();
  });

  it('flags off even with a prompt ⇒ continue entry hidden', () => {
    render(
      <TeamSurface
        run={null}
        onSelectSeat={() => {}}
        onSuggest={() => {}}
        canSuggest
        composerLive={false}
        lastPrompt="x"
      />,
    );
    expect(screen.queryByRole('button', { name: '用刚才那句话组一组' })).toBeNull();
  });

  it('a live run exposes each real member in the architecture', () => {
    render(<TeamSurface run={FIXTURE_TEAM_RUN} onSelectSeat={() => {}} />);
    expect(screen.queryByRole('heading', { name: FIXTURE_TEAM_RUN.summary.oneLiner })).toBeNull();
    expect(screen.getByText('进行中')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: '团队架构' }));
    expect(screen.getByRole('button', { name: /需求分析师 已完成/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /实施工程师 运行中/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /质量审查员 排队/ })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /实施工程师 运行中/ })).toHaveLength(1);
  });

  it.each(['code', 'work'] as const)('distinguishes the coordinator from the requirements seat in old %s histories', surface => {
    const [person, worker, reviewer] = FIXTURE_TEAM_RUN.seats;
    const run = runWith({ frozenProfile: { ...FIXTURE_FROZEN_PROFILE, surface }, seats: [
      { ...person!, displayName: '代表你' },
      { ...worker!, displayName: '动手 · 2' },
      { ...reviewer!, displayName: '交付复核' },
    ] });
    const select = vi.fn();
    render(<TeamSurface run={run} onSelectSeat={select} />);
    fireEvent.click(screen.getByRole('tab', { name: '团队架构' }));
    const map = within(screen.getByLabelText('团队分工与当前进展，可左右滚动'));
    expect(map.getByRole('button', { name: '与 Personal Agent 协调团队方向' })).toBeTruthy();
    fireEvent.click(map.getByRole('button', { name: '需求分析师 已完成' }));
    expect(select).toHaveBeenCalledWith(person!.id);
    expect(map.getByRole('button', { name: '实施工程师 · 2 运行中' })).toBeTruthy();
    expect(map.getByRole('button', { name: '交付复核 排队' })).toBeTruthy();
  });

  it.each(['code', 'work'] as const)('keeps the architecture while showing current progress and unassigned seats in %s', surface => {
    const worker = { ...FIXTURE_TEAM_RUN.seats[1]!, round: 2 };
    const queued = { ...FIXTURE_TEAM_RUN.seats[2]!, id: 'queued:reviewer', memberId: 'reviewer', summary: '' };
    const run = runWith({ lifecycle: 'open', frozenProfile: { ...FIXTURE_FROZEN_PROFILE, surface }, seats: [worker, queued],
      reports: [
        { id: 'current', kind: 'progress', seatId: worker.id, round: 2, text: '正在核对第二轮的验收证据。' },
        { id: 'prior', kind: 'progress', seatId: worker.id, round: 1, text: '第一轮进展。' },
      ] });
    const { rerender } = render(<TeamSurface run={run} onSelectSeat={() => {}} />);
    fireEvent.click(screen.getByRole('tab', { name: '团队架构' }));
    const map = screen.getByLabelText('团队分工与当前进展，可左右滚动');
    expect(within(map).getByRole('button', { name: '与 Personal Agent 协调团队方向' })).toBeTruthy();
    expect(within(map).getByRole('button', { name: '实施工程师 运行中' }).textContent).toContain('正在核对第二轮的验收证据。');
    expect(within(map).queryByText('第一轮进展。')).toBeNull();
    expect(within(map).getByRole('button', { name: '质量审查员 待分派' })).toBeTruthy();

    rerender(<TeamSurface run={{ ...run, lifecycle: 'closed', status: 'cancelled', endedAt: run.updatedAt + 1,
      seats: [{ ...worker, status: 'cancelled' }, { ...queued, status: 'cancelled' }] }} onSelectSeat={() => {}} />);
    expect(within(map).getByRole('button', { name: '实施工程师 已取消' })).toBeTruthy();
    expect(within(map).getByRole('button', { name: '质量审查员 未分派' }).querySelector('.team-map-member__task')).toBeNull();
  });

  it('clicking a member selects it and the detail return preserves the run', () => {
    const onSelect = vi.fn();
    const first = render(<TeamSurface run={FIXTURE_TEAM_RUN} onSelectSeat={onSelect} />);
    fireEvent.click(screen.getByRole('tab', { name: '团队架构' }));
    fireEvent.click(screen.getByRole('button', { name: /实施工程师 运行中/ }));
    expect(onSelect).toHaveBeenCalledWith('fixture-seat-worker');
    first.unmount();

    render(
      <TeamSurface
        run={runWith({ selectedSeatId: 'fixture-seat-worker' })}
        onSelectSeat={onSelect}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '返回团队视图' }));
    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it('an expanded independent member has a return and a responsibility disclosure', () => {
    render(
      <TeamSurface
        run={runWith({ selectedSeatId: 'fixture-seat-reviewer' })}
        onSelectSeat={() => {}}
        onCancelSeat={() => {}}
      />,
    );
    expect(screen.getByRole('button', { name: '返回团队视图' })).toBeTruthy();
    expect(screen.getByText('职责')).toBeTruthy();
    expect(screen.queryByText('返回摘要')).toBeNull();
  });

  it('a terminal run stays in the run view with 新团队 available in the member menu', () => {
    render(<TeamSurface run={terminalRun('done-1')} onSelectSeat={() => {}} />);
    expect(screen.getByRole('button', { name: '新团队' }).closest('details')?.open).toBe(false);
    fireEvent.click(screen.getByLabelText('查看所有成员及当前任务'));
    expect(screen.getByRole('button', { name: '新团队' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '停止' })).toBeNull();
  });

  it('新团队 flips to idle without clearing the run', () => {
    render(<TeamSurface run={terminalRun('done-2')} onSelectSeat={() => {}} />);
    fireEvent.click(screen.getByLabelText('查看所有成员及当前任务'));
    fireEvent.click(screen.getByRole('button', { name: '新团队' }));
    expect(screen.getByText(/在设置里打开 Team|选一个模板/)).toBeTruthy();
  });

  it('新团队 stays on idle when the parent re-renders the same terminal run', () => {
    const run = terminalRun('done-stay');
    const { rerender } = render(<TeamSurface run={run} onSelectSeat={() => {}} />);
    fireEvent.click(screen.getByLabelText('查看所有成员及当前任务'));
    fireEvent.click(screen.getByRole('button', { name: '新团队' }));
    rerender(<TeamSurface run={run} onSelectSeat={() => {}} />);
    expect(screen.getByText(/在设置里打开 Team|选一个模板/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '新团队' })).toBeNull();
  });

  it('composer goal typing actually updates the input (singleton + re-render)', () => {
    const profile: TeamProfile = {
      schemaVersion: 1,
      id: 'small-change',
      origin: 'builtin',
      surface: 'code',
      title: '实现小改动',
      createdAt: 1,
      updatedAt: 1,
      members: [
        { memberId: 'm-p', baseRole: 'person', displayName: '代表你', overlay: { model: 'inherit', skills: [], systemPromptOverlay: '' } },
        { memberId: 'm-w', baseRole: 'worker', displayName: '动手', overlay: { model: 'inherit', skills: [], systemPromptOverlay: '' } },
      ],
    };
    render(
      <TeamSurface
        run={null}
        composerLive
        templateProfiles={[profile]}
        onSelectSeat={() => {}}
      />,
    );
    fireEvent.click(screen.getByText('实现小改动'));
    const input = screen.getByPlaceholderText('这场团队要完成什么');
    fireEvent.change(input, { target: { value: '把登录页收口' } });
    expect(screen.getByDisplayValue('把登录页收口')).toBeTruthy();
  });

  it('Escape collapses the expanded member', () => {
    const onSelect = vi.fn();
    render(
      <TeamSurface
        run={runWith({ selectedSeatId: 'fixture-seat-worker' })}
        onSelectSeat={onSelect}
      />,
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it('stop renders for a live run and is wired through onStopRun', () => {
    const onStop = vi.fn();
    render(
      <TeamSurface run={FIXTURE_TEAM_RUN} onSelectSeat={() => {}} onStopRun={onStop} />,
    );
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });
});
