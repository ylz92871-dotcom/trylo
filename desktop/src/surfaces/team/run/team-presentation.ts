import { TEAM_COORDINATOR_NAME, teamMemberDisplayName, teamMemberSummary } from '../../../domain/team-role-names';
import { SEAT_STATUS_LABEL } from '../../shared/status';
import type { SeatInstance, TeamRun } from '../team-types';
import type { TeamHandoffRecord, TeamProgressReport } from '../../../domain/team-progress';
import { assignmentText } from '../team-progress-projection';

export const memberName = (seat: SeatInstance): string => teamMemberDisplayName(seat.seat, seat.displayName);

export function historicalMemberName(run: TeamRun, memberId?: string): string {
  const member = run.frozenProfile.members.find(candidate => candidate.memberId === memberId);
  return member ? teamMemberDisplayName(member.baseRole, member.displayName) : '历史成员';
}
/** A frozen placeholder keeps this identity until the runtime binds a dispatch. */
export const wasNotDispatched = (seat: SeatInstance): boolean =>
  seat.memberId !== undefined && seat.id === `queued:${seat.memberId}`;

export function memberProgress(seat: SeatInstance, reports: readonly TeamProgressReport[] = []): string | undefined {
  if (wasNotDispatched(seat)) return undefined;
  if (seat.error) return seat.error;

  const report = reports.filter(item => (item.seatId === seat.id || (seat.memberId !== undefined && item.memberId === seat.memberId))
    && (item.round === undefined || seat.round === undefined || item.round === seat.round)
    && item.text.trim()
    && (item.kind === 'progress' || item.kind === 'blocked' || item.kind === 'ready')).at(-1);
  if (report) return report.text;

  const observation = seat.observations?.filter(item => item.kind === 'report' && (seat.round === undefined || item.round === seat.round)).at(-1);
  if (observation?.text?.trim()) return observation.text;
  const summary = teamMemberSummary(seat.seat, seat.summary).trim();
  return /^你是|^#{1,3}\s|^(?:Intent|Veto|User questions)/i.test(summary)
    || summary === memberState(seat) ? undefined : summary || undefined;
}
export const memberAssignment = (seat: SeatInstance): string | undefined => {
  const prompt = seat.conversation?.find(round => round.round === seat.round)?.prompt ?? seat.prompt;
  return prompt ? assignmentText(prompt).replace(/\s+/g, ' ').trim() || undefined : undefined;
};
export const currentTask = (seat: SeatInstance): string => memberAssignment(seat) ?? '';
export const shortText = (text: string, max = 100): string => text.length > max ? `${text.slice(0, max - 1)}…` : text;
export function memberState(seat: SeatInstance): string {
  if (wasNotDispatched(seat)) return seat.status === 'queued' ? '待分派' : '未分派';
  if (seat.parked && seat.canReceiveInput) return '待分派';
  if (seat.status === 'running' && seat.awaitingInput === true) return '等待后续';
  return SEAT_STATUS_LABEL[seat.status];
}
export const timeLabel = (at: number | undefined): string => at === undefined ? ''
  : new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
export const findMember = (run: TeamRun, seatId: string, memberId?: string): SeatInstance | undefined =>
  run.seats.find(seat => seat.id === seatId) ?? (memberId ? run.seats.find(seat => seat.memberId === memberId) : undefined);
export const handoffState = (handoff: TeamHandoffRecord): string => ({ sending: '发送中', sent: '已发送', queued: '已入队',
  continued: '已续接', restarted: '已重启', received: '已开始处理', answered: '已答复', failed: '投递失败' })[handoff.status];

export function handoffBody(handoff: TeamHandoffRecord): string {
  if (!handoff.context) return handoff.message;
  const context = handoff.context;
  const sections: [string, readonly string[]][] = [['产物', context.artifacts], ['已有证据（仍须独立核验）', context.evidence],
    ['待办', context.pending], ['阻塞', context.blockers]];
  return [handoff.message, `### 交接范围\n${context.scope}`, ...sections.filter(([, items]) => items.length)
    .map(([label, items]) => `### ${label}\n${items.map(item => `- ${item}`).join('\n')}`)].join('\n\n');
}

export function handoffSender(run: TeamRun, handoff: TeamHandoffRecord): string {
  if (!handoff.fromSeatId) return TEAM_COORDINATOR_NAME;
  const from = findMember(run, handoff.fromSeatId, handoff.fromMemberId);
  return from ? memberName(from) : historicalMemberName(run, handoff.fromMemberId);
}
