import { useState } from 'react'
import { Boxes } from 'lucide-react'
import { BodyScene } from './BodyScene'
import type { AssemblyRow } from './body-result-input'
import { choiceLabel, designLabel, outcome } from './report-format'

export default function AssemblyReview({ rows }: { rows: AssemblyRow[] }) {
  const [selection, select] = useState(rows.length - 1)
  const row = rows[selection]
  if (!row) return null
  return (
    <section className="physical-dock" aria-label="装配方案">
      <div className="physical-shell" data-editing="false">
        <div className="physical-shell__head">
          <Boxes size={16} aria-hidden /><h2>装配方案</h2><span>初始姿态</span>
        </div>
        <div className="physical-shell__body">
          <div className="physical-playback">
            <div className="physical-playback__scene">
              <BodyScene task={row.task} body={row.attempt.body} frame={null} />
              <div className="physical-playback__label">{designLabel(row.attempt)}</div>
            </div>
            <div className="physical-inspector">
              <div className="physical-inspector__detail">
                {rows.map(({ episode, attempt, revoked }, i) => (
                  <button key={attempt.id} type="button" className="physical-assembly-choice"
                    aria-pressed={i === selection} onClick={() => select(i)}>
                    <span>任务 {episode}</span>
                    <span>{designLabel(attempt)}<small>{choiceLabel(attempt.choice)}{revoked && ' · 经验已撤回'}</small></span>
                    <span>{outcome(attempt)}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
