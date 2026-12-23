import { lazy, Suspense, useContext, useId, useState } from 'react'
import type { MouseEvent } from 'react'
import type { LucideIcon } from 'lucide-react'
import { Box, ChevronRight, PanelRightOpen, Waypoints } from 'lucide-react'
import { PhysicalPreviewContext } from './physical-preview'
import { simulationAvailability } from './simulation-availability'
import { DEFAULT_CHAIN } from './synthesis/types'
import type { ChainSeed } from './synthesis/types'
import type { ToolPlatformState } from '../../tooling/use-tool-platform-state'
import type { EpisodeResult, Experiment, SimulationRun } from './types'

const SimulationDialog = lazy(() => import('./SimulationDialog'))

export interface Comparison {
  input: Experiment
  run?: SimulationRun
  history?: EpisodeResult
  description: string
}

export interface LocalExperiment {
  input: Experiment
  run?: SimulationRun
  previous?: Comparison
}

// Stable identity so clicking the entry again while a design is running keeps
// the mounted panel instead of starting a new one.
const DEFAULT_SEED: ChainSeed = { input: DEFAULT_CHAIN }

const SIMULATION_HINT = '调整参数，回放搬运过程与力矩'
const SYNTHESIS_HINT = '从库存组装夹爪，试抓后按结果改版'
const NO_PREVIEW_HINT = '当前窗口没有预览栏，请在工具面板中打开'

interface TileProps {
  icon: LucideIcon
  title: string
  hint: string
  trailing: LucideIcon
  disabled?: boolean
  dialog?: boolean
  onClick?: (event: MouseEvent<HTMLButtonElement>) => void
}

// One entry of the tool-panel launcher. The accessible name is the title only;
// the hint is announced as its description (or as a note when unavailable).
function LaunchTile({ icon: Icon, title, hint, trailing: Trailing, disabled, dialog, onClick }: TileProps) {
  const id = useId()
  return (
    <button className="physical-tile" type="button" disabled={disabled} onClick={onClick}
      aria-haspopup={dialog ? 'dialog' : undefined}
      aria-labelledby={`${id}-title`} aria-describedby={`${id}-hint`}>
      <span className="physical-tile__icon" aria-hidden><Icon size={16} /></span>
      <span className="physical-tile__text">
        <span className="physical-tile__title" id={`${id}-title`}>{title}</span>
        <span className="physical-tile__hint" id={`${id}-hint`} role={disabled ? 'note' : undefined}>{hint}</span>
      </span>
      {!disabled && <Trailing className="physical-tile__trail" size={14} aria-hidden />}
    </button>
  )
}

interface LauncherProps {
  platform?: ToolPlatformState | null
  initial?: Experiment
  recorded?: EpisodeResult
}

export function SimulationLauncher({ platform, initial, recorded }: LauncherProps) {
  const preview = useContext(PhysicalPreviewContext)
  const [mode, setMode] = useState<string | null>(null)
  const [session, setSession] = useState<LocalExperiment>()
  const unavailable = simulationAvailability(platform, !!initial)

  // The design-from-parts entry belongs to the tool settings surface, not to a
  // recorded conversation result. Old history keeps its single compact action.
  const creates = !initial && !recorded

  const openDialog = (event: MouseEvent<HTMLButtonElement>) =>
    setMode(event.currentTarget.closest<HTMLElement>('[data-mode]')?.dataset.mode ?? '')

  const dialog = mode !== null && (
    <Suspense fallback={<small role="status">正在打开仿真…</small>}>
      <SimulationDialog mode={mode} session={session ?? (initial && { input: initial })}
        recorded={session ? undefined : recorded}
        onClose={next => { setSession(next); setMode(null) }}
        unavailable={unavailable} onCheck={platform?.refresh} checking={platform?.loading} />
    </Suspense>
  )

  // Conversation results keep a single inline button next to their summary.
  if (!creates) return preview ? (
    <button className="physical-launch" type="button" onClick={() => preview({ initial, recorded })}>
      <PanelRightOpen size={15} aria-hidden />在侧栏预览
    </button>
  ) : (
    <>
      <button className="physical-launch" type="button" aria-haspopup="dialog" onClick={openDialog}>
        <Box size={15} aria-hidden />用这些参数打开仿真<ChevronRight size={14} aria-hidden />
      </button>
      {dialog}
    </>
  )

  // Tool panel (Code left rail and Work settings share this launcher).
  return (
    <div className="physical-launcher" role="group" aria-label="机械臂入口">
      {preview ? <>
        <LaunchTile icon={Box} title="打开搬运仿真" hint={SIMULATION_HINT} trailing={PanelRightOpen}
          onClick={() => preview({ initial, recorded })} />
        <LaunchTile icon={Waypoints} title="从零件设计身体" hint={SYNTHESIS_HINT} trailing={PanelRightOpen}
          onClick={() => preview({ synthesis: DEFAULT_SEED })} />
      </> : <>
        <LaunchTile icon={Box} title="打开搬运仿真" hint={SIMULATION_HINT} trailing={ChevronRight}
          dialog onClick={openDialog} />
        <LaunchTile icon={Waypoints} title="从零件设计身体" hint={NO_PREVIEW_HINT} trailing={ChevronRight}
          disabled />
      </>}
      {dialog}
    </div>
  )
}
