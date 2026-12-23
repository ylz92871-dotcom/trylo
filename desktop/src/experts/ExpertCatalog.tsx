import { useState } from 'react'
import type {
  ExpertRequest,
  ExpertVersion,
} from '../../../new trylo cli/src/internal/subagent/experts/contracts'
import {
  EXPERT_CATEGORY_ORDER,
  EXPERT_REQUEST_LABELS,
  EXPERT_ROLE_LABELS,
  expertTone,
  isBuiltinExpert,
} from './presentation'
import { ArrowUpRight, Plus, Search, Star } from 'lucide-react'
import { ExpertObjectIcon } from '../components/tool-library/LibraryObjectIcon'

const ALL = '全部'
const MINE = '我的'

/** WorkBuddy-style catalog: built-in specialists and saved experts share one list. */
export function ExpertCatalog({
  experts,
  requests,
  busy,
  phase,
  text,
  queriedText,
  onText,
  onQuery,
  onExpert,
  onRequest,
  onCreate,
}: {
  readonly experts: readonly ExpertVersion[]
  readonly requests: readonly ExpertRequest[]
  readonly busy: boolean
  readonly phase: 'loading' | 'ready' | 'error'
  readonly text: string
  readonly queriedText: string
  readonly onText: (text: string) => void
  readonly onQuery: () => void
  readonly onExpert: (expert: ExpertVersion) => void
  readonly onRequest: (request: ExpertRequest) => void
  readonly onCreate: () => void
}) {
  const [category, setCategory] = useState<string>(ALL)

  const builtins = experts.filter((expert) => isBuiltinExpert(expert))
  const mine = experts.filter((expert) => !isBuiltinExpert(expert))
  const pending = requests.filter((item) => item.state !== 'saved' && item.state !== 'rejected')
  const counts = new Map<string, number>()
  for (const expert of builtins) {
    const name = expert.builtin?.category ?? ''
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  const categories = [
    ...EXPERT_CATEGORY_ORDER.filter((name) => counts.has(name)),
    ...[...counts.keys()].filter((name) => !EXPERT_CATEGORY_ORDER.includes(name)),
  ]
  const activeCategory =
    category === MINE
      ? mine.length > 0
        ? MINE
        : ALL
      : category === ALL || counts.has(category)
        ? category
        : ALL
  const shownBuiltins =
    activeCategory === ALL || activeCategory === MINE
      ? activeCategory === ALL
        ? builtins
        : []
      : builtins.filter((expert) => expert.builtin?.category === activeCategory)
  const queried = queriedText.trim()
  const searching = queried.length > 0
  const empty = phase === 'ready' && experts.length === 0 && pending.length === 0
  const showMine = (activeCategory === ALL || activeCategory === MINE) && (!empty || !searching)
  const showBuiltin = activeCategory !== MINE

  return (
    <aside className="expert-library__catalog" aria-label="专家库目录">
      <header className="expert-library__masthead">
        <div className="expert-library__masthead-copy">
          <h2>专家库</h2>
          <p>
            {builtins.length > 0
              ? `${builtins.length} 位内置专家 · ${categories.length} 个领域，也可以按自己的方法新建专属专家。`
              : '按自己的任务和方法新建专属专家，保存后会连同版本一起沉淀到专家库。'}
          </p>
        </div>
        <button
          type="button"
          className="expert-button expert-button--primary expert-library__new"
          disabled={busy}
          onClick={(event) => {
            event.currentTarget.focus()
            onCreate()
          }}
        >
          <Plus size={15} strokeWidth={2} aria-hidden="true" />
          新建专家
        </button>
      </header>

      <form
        className="expert-library__search"
        onSubmit={(event) => {
          event.preventDefault()
          onQuery()
        }}
      >
        <label className="expert-library__search-field">
          <Search size={15} aria-hidden="true" />
          <input
            type="search"
            aria-label="搜索专家"
            value={text}
            onChange={(event) => onText(event.target.value)}
            placeholder="搜索名称、领域标签或任务示例"
          />
        </label>
        <button type="submit" className="expert-button" disabled={busy || phase === 'loading'}>
          查询
        </button>
      </form>

      {phase === 'loading' && (
        <p className="expert-library__loading" role="status">
          正在读取专家库…
        </p>
      )}

      {phase === 'ready' && (
        <>
          <div className="expert-library__filters">
            <div className="expert-library__tabs" role="group" aria-label="专家分类">
              <button
                type="button"
                className="expert-filter"
                aria-pressed={activeCategory === ALL}
                onClick={() => setCategory(ALL)}
              >
                全部
                <span>{experts.length}</span>
              </button>
              {categories.map((name) => (
                <button
                  key={name}
                  type="button"
                  className="expert-filter"
                  aria-pressed={activeCategory === name}
                  onClick={() => setCategory(name)}
                >
                  {name}
                  <span>{counts.get(name) ?? 0}</span>
                </button>
              ))}
              {mine.length > 0 && (
                <button
                  type="button"
                  className="expert-filter"
                  aria-pressed={activeCategory === MINE}
                  onClick={() => setCategory(MINE)}
                >
                  我的专家
                  <span>{mine.length}</span>
                </button>
              )}
            </div>
          </div>

          {queried && (
            <p className="expert-library__summary" role="status">
              “{queried}”匹配到 {experts.length} 位专家
            </p>
          )}

          {empty && searching && (
            <div className="expert-empty">
              <strong>没有匹配的专家</strong>
              <span>可以换个关键词，或直接新建一位专属专家。</span>
            </div>
          )}

          {showBuiltin && shownBuiltins.length > 0 && (
            <section className="expert-library__section" aria-label="内置专家">
              <div className="expert-library__section-head">
                <h3>内置专家</h3>
                <span>随应用提供 · 可直接选用</span>
              </div>
              <div className="expert-list">
                {shownBuiltins.map((expert) => (
                  <ExpertRow
                    key={expert.expertId}
                    expert={expert}
                    busy={busy}
                    onExpert={onExpert}
                  />
                ))}
              </div>
            </section>
          )}

          {showMine && (
            <section className="expert-library__section" aria-label="我的专家">
              <div className="expert-library__section-head">
                <h3>我的专家</h3>
                <span>{mine.length > 0 ? `${mine.length} 位` : '按需创建'}</span>
              </div>
              {mine.length > 0 ? (
                <div className="expert-list">
                  {mine.map((expert) => (
                    <ExpertRow
                      key={expert.expertId}
                      expert={expert}
                      busy={busy}
                      onExpert={onExpert}
                    />
                  ))}
                </div>
              ) : (
                <div className="expert-empty">
                  <strong>还没有自定义专家</strong>
                  <span>可以直接使用内置专家，或描述你的任务和做法，生成一位专属专家。</span>
                  <button
                    type="button"
                    className="expert-button"
                    disabled={busy}
                    onClick={onCreate}
                  >
                    开始创建
                  </button>
                </div>
              )}
            </section>
          )}

          {pending.length > 0 && (
            <section className="expert-library__section" aria-label="待处理与临时专家">
              <div className="expert-library__section-head">
                <h3>待处理与临时专家</h3>
                <span>{pending.length} 项</span>
              </div>
              <div className="expert-list">
                {pending.map((request) => (
                  <button
                    key={request.requestId}
                    type="button"
                    className="expert-row expert-row--request"
                    data-expert-request-id={request.requestId}
                    disabled={busy}
                    onClick={(event) => {
                      event.currentTarget.focus()
                      onRequest(request)
                    }}
                  >
                    {request.configuration ? (
                      <ExpertObjectIcon configuration={request.configuration} />
                    ) : (
                      <span className="expert-seal expert-seal--pending" aria-hidden="true">
                        申
                      </span>
                    )}
                    <span className="expert-row__body">
                      <span className="expert-row__title">
                        <strong>{request.configuration?.displayName ?? request.instruction}</strong>
                      </span>
                      <span className="expert-row__specialty">
                        {EXPERT_REQUEST_LABELS[request.state]}
                      </span>
                    </span>
                    <span className="expert-row__aside">
                      <span className="expert-row__action">继续审核</span>
                      <span className="expert-row__enter" aria-hidden="true">
                        <ArrowUpRight size={14} aria-hidden="true" />
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </aside>
  )
}

function ExpertRow({
  expert,
  busy,
  onExpert,
}: {
  readonly expert: ExpertVersion
  readonly busy: boolean
  readonly onExpert: (expert: ExpertVersion) => void
}) {
  const meta = expert.builtin
  const labels = meta ? meta.tags : expert.configuration.situations
  return (
    <button
      type="button"
      className="expert-row"
      data-expert-id={expert.expertId}
      data-tone={meta ? expertTone(meta.category) : undefined}
      data-featured={meta?.featured ? 'true' : undefined}
      disabled={busy}
      onClick={(event) => {
        event.currentTarget.focus()
        onExpert(expert)
      }}
    >
      <ExpertObjectIcon configuration={expert.configuration} builtin={meta} />
      <span className="expert-row__body">
        <span className="expert-row__title">
          <strong>{expert.configuration.displayName}</strong>
          {meta?.featured && (
            <span className="expert-mark expert-mark--featured">
              <Star size={9} fill="currentColor" strokeWidth={0} aria-hidden="true" />
              编辑精选
            </span>
          )}
        </span>
        <span className="expert-row__specialty">{expert.configuration.specialty}</span>
        {labels.length > 0 && (
          <span className="expert-row__tags">
            {labels.slice(0, 4).map((tag, index) => (
              <span key={tag}>
                {index > 0 && <i aria-hidden="true">·</i>}
                {tag}
              </span>
            ))}
          </span>
        )}
      </span>
      <span className="expert-row__aside">
        <span className="expert-row__meta">
          {meta ? meta.category : '已保存'}
          <small>
            {EXPERT_ROLE_LABELS[expert.configuration.baseRole]}席位 · v{expert.version}
          </small>
        </span>
        <span className="expert-row__enter" aria-hidden="true">
          <ArrowUpRight size={15} aria-hidden="true" />
        </span>
      </span>
    </button>
  )
}
