// Trylo Desktop — ComputerWorkflowPanel
//
// Windows-MCP whitelist session summary.

import { memo, type ReactElement } from 'react'
import { Monitor } from 'lucide-react'
import { AutoNotice } from './AutoNotice'
import { WINDOWS_TOOL_NAMES } from '../../tooling/classifiers/windows-mcp-classifier'

export interface ComputerWorkflowPanelProps {
  readonly action: string
  readonly target?: string
  readonly status: 'running' | 'done'
  readonly displayInfo?: string
  readonly autoMode?: boolean
}

function ComputerWorkflowPanelImpl(props: ComputerWorkflowPanelProps): ReactElement {
  return (
    <div className="work-activities" role="listitem" aria-label="电脑控制 · 白名单会话">
      <div className="work-activities__head" style={{ cursor: 'default' } as React.CSSProperties}>
        <Monitor size={13} aria-hidden="true" />
        <span className="work-activities__head-summary">
          电脑控制 · {props.action}
          {props.target ? ` · ${props.target}` : ''}
        </span>
      </div>
      {props.displayInfo ? (
        <div className="auto-notice auto-notice--info">
          <span className="auto-notice__detail">
            {props.displayInfo} · 原图可在电脑悬浮窗查看
          </span>
        </div>
      ) : null}
      <AutoNotice
        id={`computer:${props.action}:${props.target ?? ''}`}
        tone="warn"
        title={`${props.action} 已执行`}
        detail={
          props.autoMode
            ? `${WINDOWS_TOOL_NAMES.length} 项受控桌面能力 · 3s 后自动继续`
            : `${WINDOWS_TOOL_NAMES.length} 项受控桌面能力`
        }
        autoContinueMs={props.autoMode ? 3000 : 0}
      />
    </div>
  )
}

export const ComputerWorkflowPanel = memo(ComputerWorkflowPanelImpl)
