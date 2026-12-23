import { describe, expect, it } from 'vitest'
import type { Vec2, Vec3 } from '../types'
import { makeChainRun } from './fixtures.test-support'
import { chainPose } from './kinematics'
import { axisNames } from './types'

function measured(links: number[], stroke: number, q: number[]) {
  const run = makeChainRun('pivot')
  const assembly = { ...run.result.attempts[0]!.assembly, links_mm: links, stroke_mm: stroke }
  const trace = run.traces[0]!
  trace.axes = axisNames(assembly)
  trace.frames[0]!.joints_si = [...q, 0.14, 0.021, 0.021]
  return { assembly, trace }
}

describe('measured serial chain', () => {
  it('starts at the installation, not the command or a precomputed tool site', () => {
    const { assembly, trace } = measured([170], 0, [0, 0])
    trace.frames[0]!.command_si[0] = Math.PI
    const pose = chainPose(assembly, trace, 0)
    expect(pose.points).toEqual([[0, -150], [170, -150]])
    expect(pose.carriage).toEqual([170, -150, 140])
    expect(pose.railEnd).toEqual([170, -150])
    expect(pose.toolYaw).toBe(0)
  })

  it('distinguishes rail extent, measured travel and the counter-rotating wrist', () => {
    const { assembly, trace } = measured([63, 107], 120, [Math.PI / 2, -Math.PI / 2, 0.035, 0.4])
    const pose = chainPose(assembly, trace, 0)
    expect(pose.points[1]![1]).toBeCloseTo(-87)
    expect(pose.points[2]![0]).toBeCloseTo(107)
    expect(pose.railEnd[0]).toBeCloseTo(227)
    expect(pose.carriage[0]).toBeCloseTo(142)
    expect(pose.carriage[2]).toBeCloseTo(140)
    expect(pose.toolYaw).toBeCloseTo(0.4)
  })

  it('has no implicit wrist or bar on a bare rail', () => {
    const { assembly, trace } = measured([], 250, [0.072])
    expect(chainPose(assembly, trace, 0)).toEqual({
      points: [[0, -150]], carriage: [72, -150, 140], railEnd: [250, -150], toolYaw: 0,
    })
  })

  it('preserves continuous turns across the negative X axis', () => {
    const { assembly, trace } = measured([100], 0, [Math.PI - 0.001, 0])
    const a = chainPose(assembly, trace, 0)
    trace.frames[0]!.joints_si[0] = Math.PI + 0.001
    const b = chainPose(assembly, trace, 0)
    expect(b.toolYaw - a.toolYaw).toBeCloseTo(0.002)
    expect(b.carriage[1] - a.carriage[1]).toBeCloseTo(-0.2)
  })

  it('does not substitute commands for absent or mismatched samples', () => {
    const { assembly, trace } = measured([100], 0, [0, 0])
    expect(() => chainPose(assembly, trace, -1)).toThrow()
    expect(() => chainPose(assembly, trace, 0.5)).toThrow()
    trace.axes.reverse()
    expect(() => chainPose(assembly, trace, 0)).toThrow()
    trace.axes.reverse()
    trace.frames[0]!.joints_si[0] = NaN
    expect(() => chainPose(assembly, trace, 0)).toThrow()
  })

  it('has no implicit reach or wrist on a fixed base', () => {
    const run = makeChainRun('pivot')
    const assembly = { ...run.result.attempts[0]!.assembly, links_mm: [], stroke_mm: 0 }
    const trace = run.traces[0]!
    trace.axes = axisNames(assembly)
    trace.frames[0]!.joints_si = [0.14, 0.021, 0.021]
    expect(chainPose(assembly, trace, 0)).toEqual({
      points: [[0, -150]], railEnd: [0, -150], carriage: [0, -150, 140], toolYaw: 0,
    })
  })

  it('matches the measured encoder on moving joints, reach and wrist', () => {
    const run = makeChainRun('pivot')
    const assembly = { ...run.result.attempts[0]!.assembly, links_mm: [80, 60], stroke_mm: 100 }
    const trace = run.traces[0]!
    trace.axes = axisNames(assembly)
    const rows: { q: number[], points: Vec2[], railEnd: Vec2, carriage: Vec3, toolYaw: number }[] = [
      { q: [0, 0, 0.05, 0.2, 0.14], points: [[0, -150], [80, -150], [140, -150]],
        railEnd: [240, -150], carriage: [190, -150, 140], toolYaw: 0.2 },
      { q: [Math.PI / 2, -Math.PI / 2, 0, -0.3, 0.1], points: [[0, -150], [0, -70], [60, -70]],
        railEnd: [160, -70], carriage: [60, -70, 100], toolYaw: -0.3 },
      { q: [Math.PI, Math.PI / 2, 0.1, 0.5, 0.15], points: [[0, -150], [-80, -150], [-80, -210]],
        railEnd: [-80, -310], carriage: [-80, -310, 150], toolYaw: 3 * Math.PI / 2 + 0.5 },
      { q: [-Math.PI / 2, Math.PI / 2, 0.02, 0, 0.14], points: [[0, -150], [0, -230], [60, -230]],
        railEnd: [160, -230], carriage: [80, -230, 140], toolYaw: 0 },
    ]
    rows.forEach((row, index) => {
      const frame = trace.frames[index]!
      frame.joints_si = [...row.q, 0.021, 0.021]
      frame.encoder_mm = row.carriage
      frame.command_si = Array(7).fill(9.9)
      const pose = chainPose(assembly, trace, index)
      expect(pose.points).toHaveLength(row.points.length)
      pose.points.forEach((point, i) => point.forEach((value, axis) =>
        expect(value).toBeCloseTo(row.points[i]![axis]!, 9)))
      pose.railEnd.forEach((value, axis) => expect(value).toBeCloseTo(row.railEnd[axis]!, 9))
      pose.carriage.forEach((value, axis) => expect(value).toBeCloseTo(frame.encoder_mm[axis]!, 9))
      expect(pose.toolYaw).toBeCloseTo(row.toolYaw, 9)
    })
  })
})
