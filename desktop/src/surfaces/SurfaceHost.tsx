import { useState, type ReactElement, type ReactNode } from 'react';
import { TeamSurface } from './team/TeamSurface';
import { teamComposerFor } from './team/composer/composer-draft';
import { collaborationViewKey, type CollaborationSurface, type CollaborationViewScope } from './types';
import { SubagentDrafts } from '../components/chat/subagent-drafts';
import type { TeamRun } from './team/team-types';
import type { TeamProfile } from './team/team-profile-types';
import type { ModelChoice } from './team/composer/composer-store';
import type { ExpertLibraryClient } from '../experts';
import type { HostedApprovalIdentity } from '../components/chat/ConversationPresentation';

export interface SurfaceHostProps {
  readonly composerScope?: CollaborationViewScope;
  readonly teamApprovals?: ReactNode;
  readonly hostedApprovals?: readonly HostedApprovalIdentity[];
  readonly onTeamMemberInput?: import('../host-adapter/subagent-contract').SendSubagentInput;
  readonly collaborationSurface: CollaborationSurface;
  /** The current Person (Code/Work) view. Pass the existing ChatPanel
   *  as `children` so the Person surface stays byte-identical to today. */
  readonly personView: ReactNode;
  /** The TeamRun attached to the current Person conversation, or null
   *  if there isn't one yet. */
  readonly teamRun: TeamRun | null;
  /** `teamAccessEnabled && teamComposerEnabled` (Foundation spec §9.4). */
  readonly composerLive?: boolean;
  readonly composerDisabledReason?: string;
  /** Builtin templates for the current TopLevelMode (App derives them
   *  from user-learning — surfaces cannot import it). */
  readonly templateProfiles?: readonly TeamProfile[];
  readonly customProfiles?: readonly TeamProfile[];
  readonly modelChoices?: readonly ModelChoice[];
  readonly expertClient?: ExpertLibraryClient;
  /** PR-7 wires the launch; PR-8 wires the suggest seeding. */
  readonly onStartTeam?: (goal: string) => void | Promise<void>;
  readonly onSaveProfileAs?: (name: string) => void;
  readonly onDeleteProfile?: (profileId: string) => void;
  readonly onSuggest?: () => void;
  readonly canSuggest?: boolean;
  readonly onSelectTeamSeat: (seatId: string | null) => void;
  readonly onCancelTeamSeat?: (seatId: string) => void;
  /** Stop every active member of the current run. */
  readonly onStopTeamRun?: () => void;
  readonly lastPrompt?: string;
  readonly onOpenPerson?: () => void;
}

/**
 * The main-column switch (spec §1.2). Two and only two surfaces:
 *   - 'person' → render `personView` (today's ChatPanel) unchanged
 *   - 'team'   → render <TeamSurface />
 *
 * App owns the choice and team projection. Keep member drafts above the
 * Team branch so a late delivery receipt can settle after a view switch.
 * TeamRunView scopes each draft to the conversation, run and member.
 */
export function SurfaceHost(props: SurfaceHostProps): ReactElement {
  const [memberDrafts] = useState(() => new SubagentDrafts());
  if (props.collaborationSurface === 'team') {
    return (
      <TeamSurface
        key={props.composerScope && collaborationViewKey(props.composerScope)}
        composer={props.composerScope && teamComposerFor(props.composerScope)}
        personView={props.personView}
        approvals={props.teamApprovals}
        hostedApprovals={props.hostedApprovals}
        memberDrafts={memberDrafts}
        onMemberInput={props.onTeamMemberInput}
        run={props.teamRun}
        composerLive={props.composerLive}
        composerDisabledReason={props.composerDisabledReason}
        templateProfiles={props.templateProfiles}
        customProfiles={props.customProfiles}
        modelChoices={props.modelChoices}
        expertClient={props.expertClient}
        onSelectSeat={props.onSelectTeamSeat}
        {...(props.onCancelTeamSeat ? { onCancelSeat: props.onCancelTeamSeat } : {})}
        {...(props.onStopTeamRun ? { onStopRun: props.onStopTeamRun } : {})}
        {...(props.onStartTeam ? { onStartTeam: props.onStartTeam } : {})}
        {...(props.onSaveProfileAs ? { onSaveProfileAs: props.onSaveProfileAs } : {})}
        {...(props.onDeleteProfile ? { onDeleteProfile: props.onDeleteProfile } : {})}
        {...(props.onSuggest ? { onSuggest: props.onSuggest } : {})}
        {...(props.canSuggest !== undefined ? { canSuggest: props.canSuggest } : {})}
        {...(props.lastPrompt ? { lastPrompt: props.lastPrompt } : {})}
        {...(props.onOpenPerson ? { onOpenPerson: props.onOpenPerson } : {})}
      />
    );
  }
  return <>{props.personView}</>;
}
