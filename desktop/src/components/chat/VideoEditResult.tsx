import { Film, Captions, FileJson } from 'lucide-react'
import { readGeneratedMedia } from '../../host-adapter/generated-media'
import type { ToolMessage } from './types'

interface Props {
  readonly message: ToolMessage
  readonly onOpenArtifact?: (path: string) => void
}

// Only offer project-relative files from the published edit. A tool message
// can come from history, so its text is never treated as a URL or a command.
export function VideoEditResult({ message, onOpenArtifact }: Props): JSX.Element | null {
  if (!onOpenArtifact || message.status !== 'done'
    || message.outputError || !message.outputText) return null
  let value: unknown
  try { value = JSON.parse(message.outputText) } catch { return null }
  if (!value || typeof value !== 'object') return null
  if (message.tool === 'video_get_result') {
    if (!('status' in value) || value.status !== 'succeeded' || !('files' in value)) return null
    const file = readGeneratedMedia(value.files)?.[0]
    if (!file?.mimeType.startsWith('video/') || !/\.(mp4|webm)$/i.test(file.path)
      || /^[\\/]|[:\\\x00-\x1f]/.test(file.path) || file.path.split('/').some(part => !part || part === '..' || part === '.')) return null
    return <div className="tool__promote-row" role="group" aria-label="视频生成结果">
      <button type="button" className="tool__promote" title={file.path} onClick={() => onOpenArtifact(file.path)}>
        <Film size={14} aria-hidden="true" />打开成片
      </button>
      <span className="tool__promote-name">{file.path.split('/').at(-1)}</span>
    </div>
  }
  if (message.tool !== 'mcp__trylo-video__video_edit' || !('path' in value) || typeof value.path !== 'string') return null
  const path = value.path
  const match = /^\.trylo\/out\/media\/(?:([^/\\:\x00-\x1f]+)\.edit\/)?([^/\\:\x00-\x1f]+)\.mp4$/i.exec(path)
  if (!match || (match[1] && match[1] !== match[2])) return null
  const folder = path.slice(0, path.lastIndexOf('/') + 1)
  const project = folder + 'project.json'
  const otio = folder + 'timeline.otio'
  const subtitles = folder + 'captions.srt'
  const summary = 'width' in value && 'height' in value && 'duration' in value &&
    typeof value.width === 'number' && typeof value.height === 'number' && typeof value.duration === 'number'
    ? `${value.width} × ${value.height} · ${Number(value.duration.toFixed(2))} 秒` : null
  return <div className="tool__promote-row" role="group" aria-label="视频剪辑结果">
    <button type="button" className="tool__promote" title={path} onClick={() => onOpenArtifact(path)}>
      <Film size={14} aria-hidden="true" />打开成片
    </button>
    {match[1] && 'project' in value && value.project === project &&
      <button type="button" className="tool__promote" title={project} onClick={() => onOpenArtifact(project)}>
        <FileJson size={14} aria-hidden="true" />剪辑工程
      </button>}
    {match[1] && 'subtitles' in value && value.subtitles === subtitles &&
      <button type="button" className="tool__promote" title={subtitles} onClick={() => onOpenArtifact(subtitles)}>
        <Captions size={14} aria-hidden="true" />字幕文件
      </button>}
    {match[1] && 'otio' in value && value.otio === otio &&
      <button type="button" className="tool__promote" title={otio} onClick={() => onOpenArtifact(otio)}>
        <FileJson size={14} aria-hidden="true" />OTIO 剪点
      </button>}
    {summary && <span className="tool__promote-name">{summary}</span>}
  </div>
}
