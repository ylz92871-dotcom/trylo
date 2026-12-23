// Launch gate for synthesize_body. Recorded summaries stay readable without
// this: only a new run needs the connected, current tool host. Callers refresh
// the platform only from an explicit check action.
import type { ToolPlatformState } from '../../../tooling/use-tool-platform-state'
import { MUJOCO_MISSING, designToolAvailability } from '../simulation-availability'

const SYNTHESIS_MISSING = '当前工具服务缺少身体合成能力，请重载工具服务或更新 Trylo 后再运行。'

export function chainAvailability(platform: ToolPlatformState | null | undefined): string | null {
  return designToolAvailability(platform, 'synthesize_body',
    // The synthesis tool ships with the same MuJoCo runtime as simulate_body.
    // An older host can expose the latter without knowing the newer tool.
    expected => expected.includes('simulate_body') ? SYNTHESIS_MISSING : MUJOCO_MISSING)
}
