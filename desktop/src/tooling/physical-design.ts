import catalog from './tool-catalog.generated.json'
import { inputDigestOf } from './input-digest'
import type { PackageRiskClassifier } from './tool-risk-classifier'

export const DESIGN_ID = 'physical-design'
export const DESIGN_INFO = {
  group: '机器人',
  description: '离线检查机械臂的可达性、力矩、接线、视觉与 ROS 日志。配置 MuJoCo 后可从库存组装夹爪、试抓并根据结果改版。不会控制设备。',
} as const

const descriptor = catalog.packages.find(item => item.id === DESIGN_ID)
const serverName = 'trylo-body'

// Only an explicitly mounted first-party worker receives read-only routing.
// The worker accepts numerical records, never workspace paths or commands.
export const physicalDesignClassifier: PackageRiskClassifier = {
  id: DESIGN_ID,
  serverName,
  requiresActiveProfile: true,
  expectedTools: (descriptor?.expectedTools ?? []).map(name => `mcp__${serverName}__${name}`),
  classify({ at, profileId, packageId, toolName, input }) {
    const reasonCode = 'physical_design_offline'
    return {
      behavior: 'auto_allow', risk: 'read', reasonCode,
      audit: { at, profileId, packageId, toolName, reasonCode, behavior: 'auto_allow', risk: 'read',
        inputDigest: inputDigestOf(input), pathZones: [] },
    }
  },
}
