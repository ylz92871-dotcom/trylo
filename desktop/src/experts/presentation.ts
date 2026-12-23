import type {
  ExpertBaseRole,
  ExpertBuiltinMeta,
  ExpertConfiguration,
  ExpertRequestState,
} from '../../../new trylo cli/src/internal/subagent/experts/contracts'

export const EXPERT_ROLE_LABELS: Readonly<Record<ExpertBaseRole, string>> = {
  person: '用户代表',
  architect: '架构',
  worker: '实施',
  reviewer: '审查',
  verifier: '验收',
  'cad-planner': 'CAD 规划',
  'cad-verifier': 'CAD 验收',
}
export const EXPERT_REQUEST_LABELS: Readonly<Record<ExpertRequestState, string>> = {
  awaiting_creation: '等待创建授权',
  authorized: '已获创建授权',
  awaiting_retention: '待审核入库',
  revision_requested: '等待按意见修改',
  saved: '已长期保存',
  temporary: '临时（限原授权任务）',
  rejected: '未同意创建',
}

/** Display order for built-in categories; unknown categories follow in source order. */
export const EXPERT_CATEGORY_ORDER: readonly string[] = [
  '编程开发',
  '写作表达',
  '研究分析',
  '演示汇报',
  '产品验收',
  '安全合规',
]

export type ExpertTone = 'code' | 'writing' | 'research' | 'slide' | 'product' | 'security'

const CATEGORY_TONES: Readonly<Record<string, ExpertTone>> = {
  编程开发: 'code',
  写作表达: 'writing',
  研究分析: 'research',
  演示汇报: 'slide',
  产品验收: 'product',
  安全合规: 'security',
}

/** Stable accent tone for a built-in category; user experts stay neutral. */
export function expertTone(category: string | undefined): ExpertTone | undefined {
  return category === undefined ? undefined : CATEGORY_TONES[category]
}

/** Whether the version is a read-only catalog entry shipped with Trylo. */
export function isBuiltinExpert(expert: { readonly builtin?: unknown }): boolean {
  return expert.builtin !== undefined
}

/** One-character editorial seal for each specialist; built-ins map by role, saved experts by name. */
export function expertSealGlyph(
  configuration: ExpertConfiguration,
  builtin?: ExpertBuiltinMeta,
): string {
  if (builtin) {
    const name = configuration.displayName
    switch (builtin.category) {
      case '编程开发':
        return /测试/.test(name) ? '测' : '审'
      case '写作表达':
        return /公文/.test(name) ? '文' : '稿'
      case '研究分析':
        return /数据/.test(name) ? '数' : '研'
      case '演示汇报':
        return '演'
      case '产品验收':
        return /验收|核查/.test(name) ? '验' : '案'
      case '安全合规':
        return '安'
    }
  }
  const trimmed = configuration.displayName.replace(/^我的/, '').trim()
  const cjk = /[\u3400-\u9fff]/.exec(trimmed)?.[0]
  if (cjk !== undefined) return cjk
  const latin = /[A-Za-z0-9]/.exec(trimmed)?.[0]
  return latin === undefined ? '专' : latin.toUpperCase()
}
