import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import type { ToolPackageHealth } from '../../../services-host/methods'
import type { ToolPlatformState } from '../../../tooling/use-tool-platform-state'
import { simulationAvailability } from '../simulation-availability'
import { ChainReview } from './ChainReview'
import { chainAvailability } from './availability'
import { makeChainRun } from './fixtures.test-support'
import { DEFAULT_CHAIN } from './types'

const NOT_CONNECTED = '工具服务尚未连接。'
const RELOAD_REQUIRED = '工具服务有更新，请重载后再运行。'
const PACKAGE_UNAVAILABLE = '机械臂设计工具未就绪，请重新检测。'
const MUJOCO_MISSING = '未检测到 MuJoCo。请检查服务的 TRYLO_SIMULATION_PYTHON 虚拟环境。'
const SYNTHESIS_MISSING = '当前工具服务缺少身体合成能力，请重载工具服务或更新 Trylo 后再运行。'

const READY_TOOLS = ['screen_arm', 'simulate_body', 'study_bodies', 'synthesize_body']
const LEGACY_TOOLS = ['screen_arm', 'simulate_body', 'study_bodies']
const ANALYSIS_TOOLS = ['screen_arm']

function packageHealth(expectedTools: readonly string[], available = true): ToolPackageHealth {
  return {
    id: 'physical-design',
    version: '0.2.0',
    displayName: '机械臂设计与验证',
    serverName: 'trylo-body',
    builtIn: true,
    available,
    state: available ? 'installed' : 'condition-missing',
    adoption: 'trial',
    expectedTools,
    checkedAt: 0,
    autoUpdate: false,
    protocol: 'not-checked',
    detail: '',
    reportedVersion: null,
    versionMatches: null,
  }
}

interface PlatformOptions {
  health?: ToolPlatformState['serviceHealth']
  reload?: boolean
  error?: string | null
  pkg?: ToolPackageHealth | null
  loading?: boolean
}

function platform({
  health = 'ready',
  reload = false,
  error = null,
  pkg = packageHealth(READY_TOOLS),
  loading = false,
}: PlatformOptions = {}): ToolPlatformState {
  const packages = pkg ? [pkg] : []
  return {
    serviceHealth: health,
    packages,
    byId: pkg ? { [pkg.id]: pkg } : {},
    actions: {},
    loading,
    transportError: error,
    needsServiceReload: reload,
    refresh: vi.fn(),
    install: vi.fn(),
    installBrowser: vi.fn(),
    uninstall: vi.fn(),
  }
}

afterEach(() => cleanup())

describe('chainAvailability', () => {
  it('blocks a run until the tool service is connected', () => {
    expect(chainAvailability(undefined)).toBe(NOT_CONNECTED)
    expect(chainAvailability(null)).toBe(NOT_CONNECTED)
    expect(chainAvailability(platform({ health: 'stopped' }))).toBe(NOT_CONNECTED)
    expect(chainAvailability(platform({ health: 'starting' }))).toBe(NOT_CONNECTED)
    expect(chainAvailability(platform({ error: '工具服务未返回健康状态' }))).toBe(NOT_CONNECTED)
  })

  it('asks for a reload when the running service predates the desktop catalogue', () => {
    expect(chainAvailability(platform({ reload: true }))).toBe(RELOAD_REQUIRED)
    expect(chainAvailability(platform({ reload: true, health: 'stopped' }))).toBe(RELOAD_REQUIRED)
  })

  it('reports a missing or unusable package instead of blaming the mechanism', () => {
    expect(chainAvailability(platform({ pkg: null }))).toBe(PACKAGE_UNAVAILABLE)
    expect(chainAvailability(platform({ pkg: packageHealth(READY_TOOLS, false) }))).toBe(PACKAGE_UNAVAILABLE)
  })

  it('separates a missing simulation runtime from an old host without synthesis', () => {
    expect(chainAvailability(platform({ pkg: packageHealth(ANALYSIS_TOOLS) }))).toBe(MUJOCO_MISSING)
    expect(chainAvailability(platform({ pkg: packageHealth(LEGACY_TOOLS) }))).toBe(SYNTHESIS_MISSING)
  })

  it('allows the run when synthesize_body is present', () => {
    expect(chainAvailability(platform())).toBeNull()
    expect(chainAvailability(platform({ pkg: packageHealth([...LEGACY_TOOLS, 'synthesize_body']) }))).toBeNull()
  })

  it('reads the last snapshot without starting a refresh', () => {
    const ready = platform({ loading: true })
    expect(chainAvailability(ready)).toBeNull()
    expect(ready.refresh).not.toHaveBeenCalled()

    const old = platform({ pkg: packageHealth(LEGACY_TOOLS) })
    expect(chainAvailability(old)).toBe(SYNTHESIS_MISSING)
    expect(old.refresh).not.toHaveBeenCalled()
  })

  it('keeps recorded summaries readable while the launch gate blocks', () => {
    const offline = platform({ health: 'stopped' })
    expect(chainAvailability(offline)).toBe(NOT_CONNECTED)

    const blocked = makeChainRun('blocked')
    const blockedView = render(createElement(ChainReview, {
      input: DEFAULT_CHAIN,
      result: blocked.result,
      active: 0,
      onSelect: () => {},
    }))
    expect(screen.getByText('资源不可达')).toBeVisible()
    expect(screen.getByText(/共 0 次尝试/)).toBeVisible()
    blockedView.unmount()

    const pivot = makeChainRun('pivot')
    render(createElement(ChainReview, {
      input: DEFAULT_CHAIN,
      result: pivot.result,
      active: 0,
      onSelect: () => {},
    }))
    expect(screen.getByText('搬运通过')).toBeVisible()
    expect(screen.getByText(/共 1 次尝试/)).toBeVisible()
    expect(offline.refresh).not.toHaveBeenCalled()
  })
})

describe('simulationAvailability', () => {
  it('keeps a historical preview readable before any snapshot arrives', () => {
    expect(simulationAvailability(undefined, true)).toBeNull()
    expect(simulationAvailability(null, true)).toBeNull()
    expect(simulationAvailability(platform(), true)).toBeNull()
  })

  it('keeps the previous connection, reload and package reasons', () => {
    expect(simulationAvailability(undefined, false)).toBe(NOT_CONNECTED)
    expect(simulationAvailability(platform({ health: 'stopped' }), true)).toBe(NOT_CONNECTED)
    expect(simulationAvailability(platform({ health: 'down' }), false)).toBe(NOT_CONNECTED)
    expect(simulationAvailability(platform({ error: '工具服务不可用' }), false)).toBe(NOT_CONNECTED)
    expect(simulationAvailability(platform({ reload: true }), false)).toBe(RELOAD_REQUIRED)
    expect(simulationAvailability(platform({ pkg: null }), false)).toBe(PACKAGE_UNAVAILABLE)
    expect(simulationAvailability(platform({ pkg: packageHealth(READY_TOOLS, false) }), false))
      .toBe(PACKAGE_UNAVAILABLE)
  })

  it('keeps the MuJoCo reason only for a host without simulate_body', () => {
    expect(simulationAvailability(platform({ pkg: packageHealth(ANALYSIS_TOOLS) }), false))
      .toBe(MUJOCO_MISSING)
    expect(simulationAvailability(platform({ pkg: packageHealth(LEGACY_TOOLS) }), false)).toBeNull()
    expect(simulationAvailability(platform(), false)).toBeNull()
  })
})
