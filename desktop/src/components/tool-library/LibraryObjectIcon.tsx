import { Box, Braces, FileText, Globe, Table2, Wrench, type LucideIcon } from 'lucide-react'
import type { ToolLibraryItem } from '../../tool-library/client'
import type {
  ExpertBuiltinMeta,
  ExpertConfiguration,
} from '../../../../new trylo cli/src/internal/subagent/experts/contracts'
import { expertSealGlyph, expertTone } from '../../experts/presentation'
import './library-object-icon.css'

/** These are category hints from the object's own metadata, never external logos or status. */
function toolIcon(item: ToolLibraryItem): LucideIcon {
  const capabilities = [item.runtimeName ?? '', ...item.capabilities].join(' ').toLowerCase()
  if (/browser|网页|浏览器/.test(capabilities)) return Globe
  if (/json/.test(capabilities)) return Braces
  if (/\bcad\b|零件|装配/.test(capabilities)) return Box
  if (/spreadsheet|csv|表格|金额|字段/.test(capabilities)) return Table2
  if (/read_file|write_file|file|文件/.test(capabilities)) return FileText
  return Wrench
}

function ObjectIcon({
  icon: Icon,
  detail,
  tone,
}: {
  icon: LucideIcon
  detail?: boolean
  tone?: string
}) {
  return (
    <span
      className="library-object-icon"
      data-detail={detail || undefined}
      data-tone={tone}
      aria-hidden="true"
    >
      <Icon size={detail ? 18 : 16} strokeWidth={1.75} aria-hidden="true" />
    </span>
  )
}

export function ToolObjectIcon({ item, detail }: { item: ToolLibraryItem; detail?: boolean }) {
  return <ObjectIcon icon={toolIcon(item)} detail={detail} />
}

/** Editorial character seal: one serif glyph in a hairline frame, tinted only by domain. */
export function ExpertObjectIcon({
  configuration,
  builtin,
  detail,
}: {
  configuration: ExpertConfiguration
  builtin?: ExpertBuiltinMeta
  detail?: boolean
}) {
  return (
    <span
      className="expert-seal"
      data-detail={detail || undefined}
      data-tone={expertTone(builtin?.category)}
      data-builtin={builtin ? 'true' : undefined}
      aria-hidden="true"
    >
      {expertSealGlyph(configuration, builtin)}
    </span>
  )
}
