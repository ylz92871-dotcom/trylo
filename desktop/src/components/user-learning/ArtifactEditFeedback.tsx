import { useState } from 'react'
import type { CliPolicyClient, EditBaseline } from '../../user-learning/cli-policy'

export type ArtifactEditFeedbackPort = {
  readonly client: CliPolicyClient
  readonly path: string
}

export function ArtifactEditFeedback(props: ArtifactEditFeedbackPort & {
  readonly visible: boolean
  readonly open: () => Promise<void>
}) {
  const [baseline, setBaseline] = useState<EditBaseline>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  const begin = async () => {
    setBusy(true)
    setMessage('')
    const result = await props.client({ action: 'begin', path: props.path })
    if (result.status === 'ready') {
      try {
        await props.open()
        setBaseline(result)
        setMessage('在外部应用保存后，返回这里记录你的修改。')
      } catch {
        setMessage('无法打开该产物。')
      }
    } else {
      setMessage(result.status === 'none' ? '找不到可关联的原始产物版本。' : '暂时无法读取学习记录。')
    }
    setBusy(false)
  }

  const commit = async () => {
    if (!baseline) return
    setBusy(true)
    const { originId, generation, before } = baseline
    const result = await props.client({ action: 'commit', path: props.path, originId, generation, before })
    setBusy(false)
    if (result.status === 'recorded') {
      setBaseline(undefined)
      setMessage('已记录这次结构调整，相关任务可试用。')
    } else {
      setMessage(result.status === 'none' ? '没有可学习的结构调整。已保存的文件不受影响。' : '暂时无法记录这次修改。')
    }
  }

  if (!props.visible) return null

  return (
    <div className="user-policy-receipt">
      {baseline ? <>
        <button type="button" disabled={busy} onClick={() => void commit()}>记录我的修改</button>
        <button type="button" disabled={busy} onClick={() => { setBaseline(undefined); setMessage('') }}>取消记录</button>
      </> : <button type="button" disabled={busy} onClick={() => void begin()}>编辑产物并记录修改</button>}
      {message && <span role="status">{message}</span>}
    </div>
  )
}
