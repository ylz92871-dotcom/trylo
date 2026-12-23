import { ChevronRight } from 'lucide-react'
import { choiceLabel, designLabel, measure, outcome } from './report-format'
import type { BodyRule, SeriesResult } from './types'

function Evidence({ result }: { result: SeriesResult }) {
  const { learning, episodes } = result
  const labels = new Map<string, string>()
  for (const episode of episodes) {
    episode.attempts.forEach((item, index) => {
      labels.set(item.id, `任务 ${episode.episode} 第 ${index + 1} 次`)
    })
  }
  const references = (ids: string[]) => ids.map(id => labels.get(id) ?? id).join('、')
  const counts = [
    learning.rules.length ? `${learning.rules.length} 条建议` : '暂无可用建议',
    learning.conflicts.length && `${learning.conflicts.length} 条冲突`,
    learning.revoked_ids.length && `已撤回 ${learning.revoked_ids.length} 条记录`,
  ].filter(Boolean)
  const source = (rule: BodyRule) => (
    <span title={rule.source_ids.join('、')}>
      {references(rule.source_ids)} · 方块 {rule.size_mm} mm · 名义夹持能力与物重之比 {measure(rule.failed_ratio, '')} → {measure(rule.recovered_ratio, '')}
    </span>
  )

  return (
    <details className="physical-report__evidence">
      <summary className="physical-report__summary">
        <ChevronRight size={14} aria-hidden />
        <strong>经验依据</strong>
        <span>{counts.join(' · ')}</span>
      </summary>
      <div className="physical-report__facts">
        {learning.rules.map((rule, i) => <div key={i}>可参考 {source(rule)}</div>)}
        {learning.conflicts.map((rule, i) => (
          <div key={i}>暂停参考 {source(rule)}<div>反例 {references(rule.counterexample_ids)}</div></div>
        ))}
        {learning.revoked_ids.length > 0 && <div>已撤回 {references(learning.revoked_ids)}</div>}
        {learning.revoked_pairs.map((ids, i) => <div key={i}>建议失效 {references(ids)}</div>)}
        {learning.disputed_ids.length > 0 && <div>记录有冲突 {references(learning.disputed_ids)}</div>}
        {learning.unknown_ids.length > 0 && <div>无法判定 {references(learning.unknown_ids)}</div>}
        <span>仅供本轮选型参考，每次装配均需重新标定和验证。</span>
      </div>
    </details>
  )
}

export function SeriesReport({ result }: { result: SeriesResult }) {
  const revoked = new Set(result.learning.revoked_ids)
  return (
    <>
      <Evidence result={result} />
      {result.episodes.map(episode => {
        const { attempts, withdraw } = episode
        const first = attempts[0]
        const reused = first?.choice === 'transfer_contact_recovery'
        return (
          <details className="physical-report__episode" key={episode.episode}>
            <summary className="physical-report__summary">
              <ChevronRight size={14} aria-hidden />
              <strong>任务 {episode.episode}</strong>
              <span>
                {reused && '复用夹持经验 · '}
                {withdraw.length > 0 && `撤回任务 ${withdraw.join('、')} 的记录 · `}
                {first && `${first.body.axes.toUpperCase()} · `}{attempts.length} 次尝试
              </span>
              <span className="physical-report__outcome" data-verdict={episode.verdict}>{outcome(episode)}</span>
            </summary>
            <div className="physical-report__facts">
              {attempts.map((item, index) => (
                <div key={item.id} title={item.id}>
                  第 {index + 1} 次 {designLabel(item, attempts[index - 1]?.body)} · {choiceLabel(item.choice)} · {outcome(item)}
                  {revoked.has(item.id) && ' · 已撤回'}
                </div>
              ))}
              {!first && '本任务未执行搬运。'}
            </div>
          </details>
        )
      })}
    </>
  )
}
