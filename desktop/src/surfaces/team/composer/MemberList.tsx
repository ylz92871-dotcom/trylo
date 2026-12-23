import type { ReactElement } from 'react';
import { ChevronRight, X } from 'lucide-react';
import { AgentAvatarScope } from '../../../components/chat/AgentAvatar';
import { TeamMark } from '../run/TeamMark';
import { teamMemberDisplayName } from '../../../domain/team-role-names';
import { TEAM_ROLE_DISPLAY_NAME, TEAM_ROLE_DUTY, TEAM_WRITE_TOOLS, type TeamMemberSpec } from '../team-profile-types';
import { addableRoles, previewMemberOverlay, type ComposerDraft } from './composer-store';

export interface MemberListProps {
  readonly draft: ComposerDraft;
  readonly onSelect: (memberId: string | null) => void;
  readonly onAdd: (baseRole: TeamMemberSpec['baseRole']) => void;
  readonly onRemove: (memberId: string) => void;
}

function memberDuty(member: TeamMemberSpec): string {
  if (member.baseRole === 'worker') {
    const { selectableTools } = previewMemberOverlay(member);
    if (!TEAM_WRITE_TOOLS.some(tool => selectableTools.has(tool))) return '协助核对，禁用文件编辑工具';
  }
  return TEAM_ROLE_DUTY[member.baseRole];
}

export function MemberList(props: MemberListProps): ReactElement {
  const { draft } = props;
  const addable = addableRoles(draft);
  return (
    <div className="team-composer__members">
      <div className="team-composer__roster-heading">
        <strong>团队成员 · {draft.members.length}</strong>
        <span>选择成员配置分工</span>
      </div>
      <AgentAvatarScope identities={draft.members.map(member => member.memberId)}>
        <div className="team-composer__member-rows" role="list" aria-label="团队成员">
          {draft.members.map((member) => {
            const name = teamMemberDisplayName(member.baseRole, member.displayName);
            const selected = draft.selectedMemberId === member.memberId;
            const removable = member.baseRole !== 'person';
            return (
              <div
                key={member.memberId}
                role="listitem"
                className={`team-composer__member-row${selected ? ' team-composer__member-row--selected' : ''}`}
              >
                <button
                  type="button"
                  className="team-composer__member-name"
                  onClick={() => props.onSelect(selected ? null : member.memberId)}
                  aria-pressed={selected}
                >
                  <TeamMark role={member.baseRole} identity={member.memberId} size={24} />
                  <span className="team-composer__member-title">{name}</span>
                  <span className="team-composer__member-duty">
                    {memberDuty(member)}
                  </span>
                  <ChevronRight className="team-composer__member-toggle" size={15} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="team-composer__member-remove"
                  onClick={() => props.onRemove(member.memberId)}
                  disabled={!removable}
                  title={removable ? '移除该成员' : `组队必须有${TEAM_ROLE_DISPLAY_NAME.person}`}
                  aria-label={`移除 ${name}`}
                >
                  <X size={15} aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>
      </AgentAvatarScope>
      {addable.length > 0 ? (
        <div className="team-composer__add">
          {addable.map((role) => (
            <button
              key={role}
              type="button"
              className="team-composer__add-role"
              onClick={() => props.onAdd(role)}
            >
              + {TEAM_ROLE_DISPLAY_NAME[role]}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
