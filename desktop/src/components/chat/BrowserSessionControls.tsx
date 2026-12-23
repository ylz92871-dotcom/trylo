import { useState, type ReactElement } from 'react'
import type { BrowserDownloadEvent, BrowserPreviewController } from '../../tooling/use-browser-preview'

type Run = (action: () => Promise<void>) => Promise<void>

export function BrowserProfileControls({ preview, run }: { preview: BrowserPreviewController; run: Run }): ReactElement | null {
  const [confirmClear, setConfirmClear] = useState(false)
  const [pending, setPending] = useState(false)
  if (!preview.setProfileMode || !preview.clearProfile) return null
  const setProfile = preview.setProfileMode
  const clear = preview.clearProfile
  const disabled = pending || preview.lifecycleBusy === true || (preview.nativeState?.inFlight ?? 0) > 0
  const change = async (action: () => Promise<void>): Promise<void> => {
    setPending(true)
    setConfirmClear(false)
    try { await run(action) } finally { setPending(false) }
  }
  return <div className="browser-tool-sidebar__zoom-row">
    <label>登录配置 <select aria-label="浏览器登录配置" value={preview.profileMode ?? 'conversation'} disabled={disabled} onChange={event => {
      const mode = event.currentTarget.value === 'project' ? 'project' : 'conversation'
      void change(() => setProfile(mode))
    }}>
      <option value="conversation">当前对话</option>
      <option value="project">当前项目</option>
    </select></label>
    {confirmClear
      ? <span><button type="button" disabled={disabled} onClick={() => void change(clear)}>确认清除站点数据</button>
        <button type="button" onClick={() => setConfirmClear(false)}>取消</button></span>
      : <button type="button" disabled={disabled} onClick={() => setConfirmClear(true)}>清除站点数据</button>}
  </div>
}

function downloadText(event: BrowserDownloadEvent): string {
  switch (event.kind) {
    case 'started': return '开始下载 ' + event.name
    case 'progress': return event.total > 0
      ? '下载进度 ' + Math.min(100, Math.floor(event.received * 100 / event.total)) + '%'
      : '已下载 ' + event.received.toLocaleString() + ' 字节'
    case 'completed': return '下载完成 · ' + event.path
    case 'interrupted': return '下载中断'
    case 'rejected': return '下载已拒绝'
  }
}

export function BrowserSessionNotices({ preview, run }: { preview: BrowserPreviewController; run: Run }): ReactElement | null {
  const failures = preview.processFailures ?? []
  if (!failures.length && !preview.latestDownload && !preview.browserNotice) return null
  return <div className="browser-tool-sidebar__display-settings">
    {failures.map(event => <div key={event.label} className="browser-tool-sidebar__zoom-row">
      <span role="status">{event.kind === 'frame' ? '网页子框架崩溃' : event.kind === 'browser' ? '浏览器进程已退出' : '网页进程不可用'}</span>
      {preview.recoverPage && <button type="button" disabled={preview.lifecycleBusy === true || (preview.nativeState?.inFlight ?? 0) > 0} onClick={() => void run(() => preview.recoverPage!(event.label))}>恢复页面</button>}
    </div>)}
    {preview.latestDownload && <div role={preview.latestDownload.kind === 'progress' ? undefined : 'status'} style={{ overflowWrap: 'anywhere' }}>{downloadText(preview.latestDownload)}</div>}
    {preview.browserNotice && <div role="status">{preview.browserNotice}</div>}
  </div>
}
