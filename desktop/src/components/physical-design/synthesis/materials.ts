// Bill of materials for one synthesized chain assembly. This module accounts
// for cut bar stock, hinge inventory and the installed rail travel. It is not a
// manufacturing quote: no price, lead time or order quantity is produced here.
import { axisNames, MIN_CUT_MM, type ChainAssembly, type ChainTrace, type ResourceSet } from './types'

export type ChainMaterials = {
  cuts: number[]
  usedMm: number
  leftMm: number
  hingesLeft: number
  strokeMm: number
  peakReachMm: number | null
  issues: string[]
}

// The measured extension of the installed rail, read from the recording's
// reach joint. A missing trace is a legal static summary, not zero travel.
function reachPeak(assembly: ChainAssembly, trace: ChainTrace | undefined, issues: string[]): number | null {
  if (!trace) return null

  const names = axisNames(assembly)
  if (trace.axes.length !== names.length || !names.every((name, i) => trace.axes[i] === name)) {
    issues.push('trace_mismatch')
    return null
  }

  const at = names.indexOf('reach')
  if (at < 0) return 0
  if (!trace.frames.length) {
    issues.push('trace_empty')
    return null
  }

  let peak = -Infinity
  for (const frame of trace.frames) {
    const value = frame.joints_si[at]
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      issues.push('trace_invalid')
      return null
    }
    peak = Math.max(peak, value * 1000)
  }
  return peak
}

export function chainMaterials(
  assembly: ChainAssembly,
  resources: ResourceSet,
  trace?: ChainTrace,
): ChainMaterials {
  // cuts[i] is the bar driven by turn_i, following the actuator order that
  // axisNames reports. The fixed fixture and the level wrist are installed
  // modules, so they never appear here and consume no bar stock.
  const cuts = [...assembly.links_mm]
  const usedMm = cuts.reduce((sum, mm) => sum + mm, 0)
  const issues: string[] = []

  for (const mm of cuts) {
    if (!Number.isFinite(mm) || mm <= 0) issues.push('invalid_cut')
    else if (mm < MIN_CUT_MM) issues.push('cut_too_short')
    else if (mm > resources.max_link_mm + 1e-9) issues.push('cut_too_long')
  }
  // Over-budget builds are reported, not clamped: leftMm below zero is the
  // actual shortfall against the bar that is on hand.
  if (usedMm > resources.bar_mm + 1e-9) issues.push('over_bar')
  if (cuts.length > resources.hinges) issues.push('over_hinges')
  // Only the full installed stroke or no rail at all can be assembled from this
  // inventory; the planner never cuts a shorter rail.
  if (assembly.stroke_mm !== 0 && assembly.stroke_mm !== resources.stroke_mm) issues.push('stroke_unavailable')
  if (!cuts.length && !assembly.stroke_mm) issues.push('empty_assembly')

  const peakReachMm = reachPeak(assembly, trace, issues)

  return {
    cuts,
    usedMm,
    leftMm: resources.bar_mm - usedMm,
    hingesLeft: resources.hinges - cuts.length,
    strokeMm: assembly.stroke_mm,
    peakReachMm,
    issues,
  }
}
