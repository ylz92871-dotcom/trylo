import { Fragment, memo, useContext, useMemo, useState, type ReactElement } from 'react'
import { ChevronRight, PanelRightOpen } from 'lucide-react'
import { PhysicalPreviewContext } from './physical-preview'
import { EmbodimentMessage, embodimentMessages } from '../embodiment/EmbodimentMessage'
import { isArmPreviewCall, parseArmPreview } from './arm-preview-data'
import { ChainMessage, chainMessages } from './synthesis/ChainMessage'
import type { ChatMessage, ToolMessage } from '../chat/types'
import { BodyReport } from './BodyReport'
import { SimulationLauncher } from './SimulationLauncher'
import { readBodyResult } from './body-result'
import { bodyCall } from './body-result-call'
import { assemblyRows, originalExperiment } from './body-result-input'

export const BodyToolResult = memo(function BodyToolResult({ message }: { message: ToolMessage }) {
  const [showRaw, setShowRaw] = useState(false)
  const result = useMemo(() => readBodyResult(message), [message])
  const preview = useContext(PhysicalPreviewContext)
  if (!result) return null

  const batch = 'episodes' in result
  const initial = batch ? undefined : originalExperiment(message, result.task)
  const assemblies = preview && !initial ? assemblyRows(message, result) : []
  const title = batch ? '多任务仿真' : '搬运仿真'
  const description = batch
    ? result.episodes.length + ' 项任务'
    : `方块 ${result.task.size_mm} mm · ${result.task.mass_g} g`
  return (
    <section className="physical-chat" aria-label={title + '结果'}>
      <div className="physical-chat__title">
        <strong>{title}</strong>
        <span>离线 · {description}</span>
      </div>
      <BodyReport result={result} />
      <div className="physical-chat__actions">
        {initial && !batch && <SimulationLauncher key={JSON.stringify(initial)} initial={initial} recorded={result} />}
        {!!assemblies.length && preview && <button className="physical-launch" type="button"
          onClick={() => preview({ assemblies })}><PanelRightOpen size={15} aria-hidden />查看装配方案</button>}
        <details
          className="physical-chat__raw"
          onToggle={(event) => setShowRaw(event.currentTarget.open)}
        >
          <summary>
            <ChevronRight size={13} aria-hidden />
            原始输出
          </summary>
          {showRaw && (
            <pre tabIndex={0}>{message.outputText?.trim() || JSON.stringify(result, null, 2)}</pre>
          )}
        </details>
      </div>
    </section>
  )
})

function ArmPreviewLink({ message }: { message: ToolMessage }) {
  const open = useContext(PhysicalPreviewContext)
  const arm = useMemo(() => parseArmPreview(message), [message])
  return arm && open ? (
    <button className="physical-launch" type="button" onClick={() => open({ arm })}>
      <PanelRightOpen size={15} aria-hidden />预览双连杆机械臂
    </button>
  ) : null
}

function ChainResultLink({ message }: { message: ToolMessage }) {
  const preview = useContext(PhysicalPreviewContext)
  return (
    <ChainMessage
      message={message}
      open={preview ? seed => preview({ synthesis: seed }) : null}
    />
  )
}

// Keep the report mounted next to its process, independent of the transcript's
// disclosure state. The transcript and inspector retain the original tool row.
export function withEmbodimentResults(entries: readonly ChatMessage[], row: ReactElement): ReactElement {
  const tools = entries.filter(
    (entry): entry is ToolMessage => entry.kind === 'tool' && (!!bodyCall(entry.tool, entry.input) || isArmPreviewCall(entry)),
  )
  const chains = chainMessages(entries)
  const embodiments = embodimentMessages(entries)
  if (!tools.length && !chains.length && !embodiments.length) return row
  return (
    <Fragment key={row.key}>
      {row}
      {tools.map(message => isArmPreviewCall(message)
        ? <ArmPreviewLink key={'arm-' + message.id} message={message} />
        : <BodyToolResult key={'report-' + message.id} message={message} />)}
      {chains.map(message => <ChainResultLink key={'chain-' + message.id} message={message} />)}
      {embodiments.map(message => <EmbodimentMessage key={'embodiment-' + message.id} message={message} />)}
    </Fragment>
  )
}

/** Compatibility export: existing conversation wiring keeps its historical name. */
export const withBodyResults = withEmbodimentResults
