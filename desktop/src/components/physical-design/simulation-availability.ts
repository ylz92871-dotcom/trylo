import { DESIGN_ID } from '../../tooling/physical-design'
import type { ToolPlatformState } from '../../tooling/use-tool-platform-state'

const RELOAD_REQUIRED = '工具服务有更新，请重载后再运行。'
const SERVICE_OFFLINE = '工具服务尚未连接。'
const PACKAGE_UNAVAILABLE = '机械臂设计工具未就绪，请重新检测。'

export const MUJOCO_MISSING = '未检测到 MuJoCo。请检查服务的 TRYLO_SIMULATION_PYTHON 虚拟环境。'

type MissingText = string | ((expectedTools: readonly string[]) => string)

type Platform = ToolPlatformState | null | undefined

/**
 * Shared launch gate for the offline design tools. Service and package checks
 * run once before the named tool. A pure projection: it never starts a health
 * check. Reading a recorded result never calls it; only a new run does.
 */
export function designToolAvailability(
  platform: Platform,
  tool: string,
  missing: MissingText,
): string | null {
  if (!platform) return SERVICE_OFFLINE
  if (platform.needsServiceReload) return RELOAD_REQUIRED
  if (platform.serviceHealth !== 'ready' || platform.transportError) return SERVICE_OFFLINE

  const pkg = platform.packages.find(item => item.id === DESIGN_ID)
  if (!pkg?.available) return PACKAGE_UNAVAILABLE
  if (pkg.expectedTools.includes(tool)) return null
  return typeof missing === 'string' ? missing : missing(pkg.expectedTools)
}

export function simulationAvailability(
  platform: Platform,
  historical: boolean,
): string | null {
  // A historical message can be inspected even before a package snapshot arrives.
  // Every explicit run is checked again by the service.
  return historical && !platform
    ? null
    : designToolAvailability(platform, 'simulate_body', MUJOCO_MISSING)
}
