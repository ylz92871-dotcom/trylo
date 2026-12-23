import type { ReactElement } from 'react';
import { useState } from 'react';
import { teamMemberDisplayName } from '../../../domain/team-role-names';
import {
  TEAM_READ_TOOLS,
  TEAM_SHELL_TOOLS,
  TEAM_WRITE_TOOLS,
  TEAM_META_TOOLS,
  TEAM_RESEARCH_TOOLS,
  TEAM_ROLE_DISPLAY_NAME,
  TEAM_ROLE_FLOOR_TOOLS,
  type TeamMemberSpec,
} from '../team-profile-types';
import {
  previewMemberOverlay,
  type ComposerDraft,
  type MemberOverlayPreview,
  type ModelChoice,
} from './composer-store';

export interface MemberInspectorProps {
  readonly draft: ComposerDraft;
  readonly member: TeamMemberSpec | null;
  readonly modelChoices: readonly ModelChoice[];
  readonly onRename: (memberId: string, displayName: string) => void;
  readonly onPatchOverlay: (
    memberId: string,
    patch: Partial<TeamMemberSpec['overlay']>,
  ) => void;
}

/** Edit one member using the same permissions preview as the roster. */
export function MemberInspector(props: MemberInspectorProps): ReactElement {
  const member = props.member;
  const [skillsDraft, setSkillsDraft] = useState<{ memberId: string; text: string } | null>(null);

  if (!member) {
    return (
      <div className="team-composer__inspector">
        <p className="team-composer__inspector-empty">选择左侧成员查看配置</p>
      </div>
    );
  }

  const preview = previewMemberOverlay(member);
  const skillsText = skillsDraft?.memberId === member.memberId
    ? skillsDraft.text
    : member.overlay.skills.join(', ');
  const isPerson = member.baseRole === 'person';
  const isIndependent =
    member.baseRole === 'reviewer' || member.baseRole === 'verifier';

  const toggleTool = (tool: string): void => {
    const current = member.overlay.tools ?? TEAM_ROLE_FLOOR_TOOLS[member.baseRole];
    const next = current.includes(tool)
      ? current.filter((t) => t !== tool)
      : [...current, tool];
    props.onPatchOverlay(member.memberId, { tools: next });
  };

  const toolGroupProps = { preview, onToggle: toggleTool };

  return (
    <div className="team-composer__inspector">
      <div className="team-composer__field">
        <span className="team-composer__field-label">角色</span>
        <span className="team-composer__field-value">
          {TEAM_ROLE_DISPLAY_NAME[member.baseRole]}
          {isIndependent ? ' · 独立判断验收结果' : ''}
        </span>
      </div>

      <div className="team-composer__field">
        <span className="team-composer__field-label">显示名</span>
        <input
          className="team-composer__text-input"
          aria-label="显示名"
          value={isPerson ? teamMemberDisplayName(member.baseRole, member.displayName) : member.displayName}
          maxLength={24}
          disabled={isPerson}
          onChange={(e) => props.onRename(member.memberId, e.target.value)}
        />
      </div>

      <div className="team-composer__field">
        <span className="team-composer__field-label">模型</span>
        <select
          className="team-composer__select"
          aria-label="模型"
          value={member.overlay.model || 'inherit'}
          onChange={(e) => props.onPatchOverlay(member.memberId, { model: e.target.value })}
        >
          {props.modelChoices.map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.label}
            </option>
          ))}
        </select>
      </div>

      <details className="team-composer__group" open={!isPerson}>
        <summary>工具</summary>
        <p className="team-composer__group-hint">
          {preview.toolsApplied.length > 0
            ? `已选 ${preview.toolsApplied.length} 项工具`
            : '未选择工具'}
        </p>
        <p className="team-composer__group-hint">
          实际可用工具由运行时和父任务权限共同限制。
          {props.draft.surface === 'work' ? 'Work 成员的交付文件仅写入 .trylo/out。' : ''}
        </p>
        <ToolGroup
          title="文件编辑"
          tools={TEAM_WRITE_TOOLS}
          {...toolGroupProps}
        />
        <ToolGroup
          title="网络检索"
          tools={TEAM_RESEARCH_TOOLS}
          {...toolGroupProps}
        />
        <details className="team-composer__group">
          <summary>读取、终端和任务管理</summary>
          <ToolGroup title="读取" tools={TEAM_READ_TOOLS} {...toolGroupProps} />
          <ToolGroup title="终端" tools={TEAM_SHELL_TOOLS} {...toolGroupProps} />
          <ToolGroup title="任务管理" tools={TEAM_META_TOOLS} {...toolGroupProps} />
          <p className="team-composer__group-hint">
            团队成员无法再派发子任务。
          </p>
        </details>
      </details>

      <div className="team-composer__field">
        <span className="team-composer__field-label">技能</span>
        {preview.skillsDropped.length > 0 ? (
          <p className="team-composer__group-hint">
            已忽略（{preview.skillsDropped.join('、')}）— 该角色只读
          </p>
        ) : (
          <input
            className="team-composer__text-input"
            aria-label="技能"
            placeholder="逗号分隔的技能名；空 = 不加载技能"
            value={skillsText}
            onChange={(e) => setSkillsDraft({ memberId: member.memberId, text: e.target.value })}
            onBlur={() => {
              const skills = skillsText
                .split(/[,，]/)
                .map((s) => s.trim())
                .filter((s) => s.length > 0);
              props.onPatchOverlay(member.memberId, { skills });
              setSkillsDraft(null);
            }}
          />
        )}
      </div>

      <div className="team-composer__field">
        <span className="team-composer__field-label">补充指令</span>
        <textarea
          className="team-composer__textarea"
          rows={4}
          maxLength={2000}
          aria-label="补充指令"
          placeholder="补充成员的任务和交付要求"
          value={member.overlay.systemPromptOverlay}
          onChange={(e) =>
            props.onPatchOverlay(member.memberId, { systemPromptOverlay: e.target.value })}
        />
        <span className="team-composer__char-count">
          {member.overlay.systemPromptOverlay.length}/2000
        </span>
      </div>
    </div>
  );
}

function ToolGroup(props: {
  readonly title: string;
  readonly tools: readonly string[];
  readonly preview: MemberOverlayPreview;
  readonly onToggle: (tool: string) => void;
}): ReactElement {
  const { toolsApplied, selectableTools } = props.preview;
  return (
    <div className="team-composer__tool-group">
      <span className="team-composer__tool-group-title">{props.title}</span>
      {props.tools.map((tool) => {
        const checked = toolsApplied.includes(tool);
        const locked = !selectableTools.has(tool);
        return (
          <label key={tool} className="team-composer__tool" title={locked ? '当前角色或成员配置不允许使用该工具' : undefined}>
            <input
              type="checkbox"
              checked={checked}
              disabled={locked}
              onChange={() => props.onToggle(tool)}
            />
            <span>{tool}</span>
            {locked ? <span className="team-composer__locked-tag">锁定</span> : null}
          </label>
        );
      })}
    </div>
  );
}
