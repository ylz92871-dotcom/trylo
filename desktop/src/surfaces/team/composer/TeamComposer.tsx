import type { ReactElement } from 'react';
import { useState } from 'react';
import {
  addMember,
  patchOverlay,
  removeMember,
  renameMember,
  setGoal,
  setSelectedMember,
  startGate,
  type ComposerDraft,
  type ModelChoice,
} from './composer-store';
import { MemberInspector } from './MemberInspector';
import { MemberList } from './MemberList';
import type { TeamMemberSpec } from '../team-profile-types';
import { ExpertSelector, type ExpertLibraryClient } from '../../../experts';

export interface TeamComposerProps {
  readonly draft: ComposerDraft;
  readonly modelChoices: readonly ModelChoice[];
  readonly expertClient?: ExpertLibraryClient;
  readonly composerLive: boolean;
  readonly allowNoWorker: boolean;
  readonly inFlight?: boolean;
  readonly canOverwriteSaved: boolean;
  readonly onChange: (next: ComposerDraft) => void;
  readonly onStart: (goal: string) => void;
  /** Launch failure from host-launch, shown without disabling 开始. */
  readonly errorText?: string;
  readonly onSaveAs: (name: string) => void;
  readonly onSaveOverExisting?: () => void;
  readonly onBackToIdle: () => void;
}

export function TeamComposer(props: TeamComposerProps): ReactElement {
  const { draft } = props;
  const [saveAsOpen, setSaveAsOpen] = useState(false);
  const [saveAsName, setSaveAsName] = useState('');
  const [advanced, setAdvanced] = useState(false);

  const { enabled: startEnabled, reason } = startGate(draft, props);
  const selectMember = (memberId: string | null): void => {
    props.onChange(setSelectedMember(draft, memberId));
    if (!memberId) setAdvanced(false);
  };
  const patchOverlayById = (memberId: string, patch: Partial<TeamMemberSpec['overlay']>): void => {
    props.onChange(patchOverlay(draft, memberId, patch));
  };
  const selectedMember = draft.members.find((m) => m.memberId === draft.selectedMemberId) ?? null;

  return (
    <div className="team-composer">
      <header className="team-composer__head">
        <button type="button" className="team-composer__back" onClick={props.onBackToIdle}>
          返回
        </button>
        <h2 className="team-composer__title">{draft.title}</h2>
        <div className="team-composer__head-actions">
          <button
            type="button"
            className="team-composer__ghost"
            onClick={() => setSaveAsOpen((open) => !open)}
          >
            另存为
          </button>
          <button
            type="button"
            className="team-composer__start"
            disabled={!startEnabled}
            title={reason || '开始'}
            onClick={() => props.onStart(draft.goal)}
          >
            开始
          </button>
        </div>
      </header>
      {reason ? <p className="team-composer__reason">{reason}</p> : null}
      {!reason && props.errorText ? (
        <p className="team-composer__reason" role="alert">{props.errorText}</p>
      ) : null}

      <label className="team-composer__goal">
        <span className="team-composer__field-label">目标</span>
        <textarea
          className="team-composer__goal-input"
          rows={3}
          value={draft.goal}
          placeholder="这场团队要完成什么"
          onChange={(e) => props.onChange(setGoal(draft, e.target.value))}
        />
      </label>

      {saveAsOpen ? (
        <div className="team-composer__save-as">
          <input
            className="team-composer__text-input"
            placeholder="模板名称"
            maxLength={24}
            value={saveAsName}
            onChange={(e) => setSaveAsName(e.target.value)}
          />
          <button
            type="button"
            className="team-composer__ghost"
            disabled={saveAsName.trim().length === 0}
            onClick={() => {
              props.onSaveAs(saveAsName.trim());
              setSaveAsOpen(false);
              setSaveAsName('');
            }}
          >
            保存
          </button>
        </div>
      ) : null}

      <div className="team-composer__body" data-inspecting={Boolean(selectedMember)}>
        <MemberList
          draft={draft}
          onSelect={selectMember}
          onAdd={role => props.onChange(addMember(draft, role))}
          onRemove={id => props.onChange(removeMember(draft, id))}
        />
        {selectedMember ? (
          <div className="team-composer__selected">
            <strong className="team-composer__selection-title">{selectedMember.displayName}的配置</strong>
            {props.expertClient && <>
              <p className="team-composer__group-hint">选择专家后，成员仍沿用原角色和任务权限。</p>
              {selectedMember.overlay.expert && <p className="team-composer__group-hint">待派发专家：{'expertId' in selectedMember.overlay.expert
                ? `${selectedMember.overlay.expert.expertId} · ${selectedMember.overlay.expert.version ?? '最新保存版本'}` : selectedMember.overlay.expert.requestId}
                <button type="button" className="team-composer__ghost" disabled={props.inFlight} onClick={() => patchOverlayById(selectedMember.memberId, { expert: undefined })}>取消专家选择</button></p>}
              <ExpertSelector client={props.expertClient} disabled={props.inFlight} targetRole={selectedMember.baseRole}
                selected={selectedMember.overlay.expert && 'expertId' in selectedMember.overlay.expert && selectedMember.overlay.expert.version !== undefined
                  ? [{ expertId: selectedMember.overlay.expert.expertId, version: selectedMember.overlay.expert.version }] : []}
                onSelect={identity => patchOverlayById(selectedMember.memberId, { expert: { expertId: identity.expertId, version: identity.version } })} />
            </>}
            <button
              type="button"
              className="team-composer__ghost"
              aria-expanded={advanced}
              onClick={() => setAdvanced((v) => !v)}
            >
              {advanced ? '收起高级' : '高级'}
            </button>
            {advanced ? (
              <MemberInspector
                draft={draft}
                member={selectedMember}
                modelChoices={props.modelChoices}
                onRename={(id, name) => props.onChange(renameMember(draft, id, name))}
                onPatchOverlay={patchOverlayById}
              />
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
