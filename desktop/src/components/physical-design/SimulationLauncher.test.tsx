import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { LeftRailToolsPane } from '../app-shell/LeftRailToolsPane'
import { WorkToolsSettings } from '../app-shell/WorkToolsSettings'
import type { ToolPlatformState } from '../../tooling/use-tool-platform-state'
import { DEFAULT_EXPERIMENT } from './types'
import { runSimulation } from './simulation-client'
import { SimulationLauncher } from './SimulationLauncher'

vi.mock('./simulation-client', () => ({ runSimulation: vi.fn() }))
vi.mock('./BodyScene', () => ({ BodyScene: () => null }))
beforeAll(async () => { await import('./SimulationDialog') })
afterEach(() => { cleanup(); vi.resetAllMocks() })

function platform(ready: boolean): ToolPlatformState {
  const pkg = { id: 'physical-design', version: '0.2.0', displayName: '机械臂设计与验证',
    serverName: 'trylo-body', builtIn: true, available: true, state: 'installed', adoption: 'trial',
    expectedTools: ready ? ['simulate_body', 'study_bodies'] : ['screen_arm'],
    checkedAt: 0, autoUpdate: false, protocol: 'not-checked', detail: '', reportedVersion: null, versionMatches: null } as const
  return { serviceHealth: 'ready', packages: [pkg], byId: { [pkg.id]: pkg }, loading: false,
    actions: {}, transportError: null, refresh: vi.fn(), install: vi.fn(), installBrowser: vi.fn(), uninstall: vi.fn() }
}

describe('manual simulation from shared product surfaces', () => {
  for (const location of ['code', 'work', 'settings']) {
    it(location + ' opens a real task form and cancels only its own request', async () => {
      const tools = platform(true)
      render(location === 'settings' ? <WorkToolsSettings platform={tools} />
        : <LeftRailToolsPane toolPlatform={tools} workCad={location === 'work' ? false : undefined} />)
      const button = screen.getByRole('button', { name: '打开搬运仿真' })
      fireEvent.click(button)
      const form = within(await screen.findByRole('dialog', { name: '搬运仿真' }))
      const start = form.getByRole('button', { name: '运行仿真' })
      vi.mocked(runSimulation).mockReturnValueOnce(new Promise(() => {}))
      fireEvent.click(start)
      expect(runSimulation).toHaveBeenCalledWith(DEFAULT_EXPERIMENT, expect.any(AbortSignal))
      const signal = vi.mocked(runSimulation).mock.calls[0]![1]
      fireEvent.click(form.getByRole('button', { name: '停止仿真' }))
      expect(signal.aborted).toBe(true)
      expect(runSimulation).toHaveBeenCalledTimes(1)
      fireEvent.click(screen.getByRole('button', { name: '关闭搬运仿真' }))
      expect(screen.queryByRole('dialog', { name: '搬运仿真' })).toBeNull()
    })
  }
  it('keeps configuration accessible when only the offline analysis tools are installed', async () => {
    render(<WorkToolsSettings platform={platform(false)} />)
    fireEvent.click(screen.getByRole('button', { name: '打开搬运仿真' }))
    expect(await screen.findByRole('button', { name: '运行仿真' })).toBeDisabled()
    expect(screen.getByText(/TRYLO_SIMULATION_PYTHON/)).toBeVisible()
    expect(runSimulation).not.toHaveBeenCalled()
  })
  it('opens a historical task without running it until the user submits', async () => {
    const initial = { ...DEFAULT_EXPERIMENT, world: { ...DEFAULT_EXPERIMENT.world, friction_scale: .22 } }
    render(<SimulationLauncher initial={initial} />)
    fireEvent.click(screen.getByRole('button', { name: '用这些参数打开仿真' }))
    const dialog = within(await screen.findByRole('dialog', { name: '搬运仿真' }))
    expect(dialog.getByLabelText('摩擦倍率')).toHaveValue(.22)
    expect(runSimulation).not.toHaveBeenCalled()
    vi.mocked(runSimulation).mockRejectedValueOnce(new Error('runtime_unavailable'))
    fireEvent.click(dialog.getByRole('button', { name: '运行仿真' }))
    expect(await dialog.findByText(/仿真环境不可用/)).toBeVisible()
    expect(runSimulation).toHaveBeenCalledWith(initial, expect.any(AbortSignal))
  })
})
