export const TEAM_COORDINATOR_NAME = 'Personal Agent';

export const TEAM_ROLE_DISPLAY_NAME = {
  person: '需求分析师',
  architect: '架构师',
  worker: '实施工程师',
  reviewer: '质量审查员',
  verifier: '验收工程师',
  'cad-planner': 'CAD 设计工程师',
  'cad-verifier': 'CAD 验收工程师',
} as const;

type DisplayRole = keyof typeof TEAM_ROLE_DISPLAY_NAME;

const legacyNames: Readonly<Record<DisplayRole, readonly string[]>> = {
  person: ['代表你', 'Person'],
  architect: ['架构', 'Architect'],
  worker: ['动手', 'Worker'],
  reviewer: ['审查', 'Reviewer'],
  verifier: ['验收', 'Verifier'],
  'cad-planner': ['CAD 规划', 'cad-planner'],
  'cad-verifier': ['CAD 验收', 'cad-verifier'],
};

/** Recognize the exact defaults stored by older profiles and histories. */
export function teamMemberDisplayName(role: string, savedName?: string): string {
  if (!Object.hasOwn(TEAM_ROLE_DISPLAY_NAME, role)) return savedName || role;
  const knownRole = role as DisplayRole;
  const name = TEAM_ROLE_DISPLAY_NAME[knownRole];
  if (!savedName || legacyNames[knownRole].includes(savedName)) return name;
  return role === 'worker' && savedName === '动手 · 2' ? `${name} · 2` : savedName;
}

/** Older projections store the actor's former title inside veto summaries. */
export function teamMemberSummary(role: string, summary: string): string {
  return role === 'person' && summary.startsWith('Person 否决 ·')
    ? `${TEAM_ROLE_DISPLAY_NAME.person}否决${summary.slice('Person 否决'.length)}`
    : summary;
}
