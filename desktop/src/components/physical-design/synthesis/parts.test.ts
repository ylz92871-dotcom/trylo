import { describe, expect, it } from 'vitest'
import type { Part } from '../scene-geometry'
import type { Vec2 } from '../types'
import { makeChainRun } from './fixtures.test-support'
import { chainParts, mounting } from './parts'
import { axisNames } from './types'

// Build a legal attempt/trace pair around the pivot fixture's task. The caller
// supplies one measured joint vector; everything else stays a recorded frame.
function sample(links: number[], stroke: number, joints: number[]) {
  const run = makeChainRun('pivot')
  const attempt = run.result.attempts[0]!
  const trace = run.traces[0]!
  attempt.assembly = { ...attempt.assembly, links_mm: links, stroke_mm: stroke }
  trace.axes = axisNames(attempt.assembly)
  const frame = trace.frames[0]!
  frame.joints_si = [...joints]
  frame.command_si = [...joints]
  const parts = () => chainParts(run.result.task, attempt, trace, 0)
  const get = (id: string) => parts().find(p => p.id === id)
  return { run, attempt, trace, frame, parts, get }
}

function span(part: Part) {
  const [, , z, w] = part.rotation ?? [0, 0, 0, 1]
  const angle = 2 * Math.atan2(z, w)
  const half = part.size[0] / 2
  return {
    start: [part.center[0] - Math.cos(angle) * half, part.center[1] - Math.sin(angle) * half] as Vec2,
    end: [part.center[0] + Math.cos(angle) * half, part.center[1] + Math.sin(angle) * half] as Vec2,
  }
}

describe('synthesized chain geometry', () => {
  it('stacks each bar on its own layer and joins consecutive endpoints', () => {
    const { get } = sample([63, 107, 52], 0, [Math.PI / 2, -Math.PI / 2, 0, 0, 0.14, 0.021, 0.021])
    const bars = [0, 1, 2].map(i => get('bar_' + i)!)
    expect(bars.map(b => b.center[2])).toEqual([410, 390, 370])
    expect(bars.map(b => b.size)).toEqual([[63, 16, 12], [107, 16, 12], [52, 16, 12]])
    expect(bars[0]!.center[1]).toBeCloseTo(-118.5)
    expect(bars[1]!.center[1]).toBeCloseTo(-87)
    expect(bars[1]!.center[0]).toBeCloseTo(53.5)
    expect(bars[2]!.center[0]).toBeCloseTo(133)

    // The far end of one bar is the hinge point where the next bar starts.
    for (let i = 0; i < bars.length - 1; i++) {
      const end = span(bars[i]!).end
      const next = span(bars[i + 1]!).start
      expect(end[0]).toBeCloseTo(next[0], 9)
      expect(end[1]).toBeCloseTo(next[1], 9)
      // The shaft bridges both layers instead of stopping at one bar's face.
      const shaft = get('pivot-' + (i + 1))!
      const low = Math.min(bars[i]!.center[2], bars[i + 1]!.center[2]) - 6
      const high = Math.max(bars[i]!.center[2], bars[i + 1]!.center[2]) + 6
      expect(shaft.center[2] - shaft.size[1] / 2).toBeLessThanOrEqual(low)
      expect(shaft.center[2] + shaft.size[1] / 2).toBeGreaterThanOrEqual(high)
    }
    expect(get('wrist_plate')!.center).toEqual([159, -87, 318])
  })

  it('moves the carriage by the measured reading, not the command', () => {
    const { get, frame, parts } = sample([], 250, [0.137, 0.14, 0.021, 0.021])
    frame.command_si = [0.2, 0.08, 0.021, 0.021]
    expect(get('runner')!.center).toEqual([137, -150, 332])
    expect(get('lift')!.center).toEqual([137, -150, 258])
    expect(get('track')).toMatchObject({ center: [125, -150, 350], size: [250, 18, 12] })
    // A commanded 200 mm would dock the runner at the rail end. It must not.
    expect(get('runner')!.center[0]).not.toBe(200)
    expect(parts().some(p => /^(bar_|pivot-|wrist_plate$)/.test(p.id))).toBe(false)
  })

  it('keeps both pads apart for an eccentric grasp', () => {
    const { get, frame } = sample([70], 0, [0, Math.PI / 2, 0.14, -0.011, 0.019])
    frame.tcp_mm = [5, 6, 15]
    frame.gap_mm = 30
    frame.finger_offsets_mm = [-11, 19]
    expect(get('finger_l')!.center[0]).toBeCloseTo(5)
    expect(get('finger_l')!.center[1]).toBeCloseTo(-8)
    expect(get('finger_r')!.center[0]).toBeCloseTo(5)
    expect(get('finger_r')!.center[1]).toBeCloseTo(28)
    const centers = [get('finger_l')!, get('finger_r')!]
    const gap = centers[1]!.center[1] - centers[0]!.center[1] - 6
    expect(gap).toBeCloseTo(30)
    // The aperture midpoint sits at +4 mm on the wrist axis, not on the TCP.
    expect((centers[0]!.center[1] + centers[1]!.center[1]) / 2).toBeCloseTo(10)

    frame.finger_offsets_mm = [-15, 15]
    const symmetric = [get('finger_l')!, get('finger_r')!]
    expect((symmetric[0]!.center[1] + symmetric[1]!.center[1]) / 2).toBeCloseTo(6)
  })

  it('follows the dropped block independently of the tool', () => {
    const { get, frame, parts } = sample([170], 0, [0, 0, 0.14, 0.021, 0.021])
    frame.tcp_mm = [80, 0, 60]
    frame.block_mm = [80, 3, 14.9]
    frame.quat_wxyz = [0.8, 0, 0, 0.6]
    const before = parts().map(p => [p.id, p.center] as const)
    expect(get('block')).toMatchObject({ center: [80, 3, 14.9], rotation: [0, 0, 0.6, 0.8] })
    expect(get('palm')!.center).toEqual([80, 0, 111])
    expect(get('block')!.center[2]).not.toBe(get('palm')!.center[2] - 45)

    frame.block_mm = [80, 4, 15]
    const moved = parts().map(p => [p.id, p.center] as const)
    expect(moved.filter(([id]) => id !== 'block')).toEqual(before.filter(([id]) => id !== 'block'))
    expect(get('block')!.center).toEqual([80, 4, 15])
  })

  it('keeps every identity stable across a recorded run', () => {
    const run = makeChainRun('pivot')
    const attempt = run.result.attempts[0]!
    const trace = run.traces[0]!
    const ids = trace.frames.map((_, index) => chainParts(run.result.task, attempt, trace, index).map(p => p.id))
    expect(ids.length).toBe(51)
    for (const list of ids) {
      expect(list).toEqual(ids[0])
      expect(new Set(list).size).toBe(list.length)
    }
    const reference = trace.frames.map((_, index) =>
      chainParts(run.result.task, attempt, trace, index).filter(p => p.reference).map(p => p.id))
    expect(reference.every(list => list.join() === reference[0]!.join())).toBe(true)
  })

  it('omits every part that belongs to an absent axis', () => {
    const bare = sample([], 0, [0.14, 0.021, 0.021]).parts()
    const rail = sample([], 250, [0.137, 0.14, 0.021, 0.021]).parts()
    const turn = sample([70], 0, [0, 0, 0.14, 0.021, 0.021]).parts()
    const both = sample([70], 100, [0, 0.1, 0, 0.14, 0.021, 0.021]).parts()
    const ids = (parts: Part[]) => new Set(parts.map(p => p.id))
    const has = (set: Set<string>, id: string) => set.has(id)

    expect([...ids(bare)].some(id => id.startsWith('bar_'))).toBe(false)
    expect(has(ids(bare), 'wrist_plate')).toBe(false)
    expect(has(ids(bare), 'track')).toBe(false)
    expect(has(ids(bare), 'runner')).toBe(false)
    expect(has(ids(bare), 'shoe')).toBe(false)

    expect(has(ids(rail), 'track')).toBe(true)
    expect(has(ids(rail), 'runner')).toBe(true)
    expect(has(ids(rail), 'wrist_plate')).toBe(false)
    expect(has(ids(rail), 'end-drive')).toBe(false)

    expect(has(ids(turn), 'track')).toBe(false)
    expect(has(ids(turn), 'runner')).toBe(false)
    expect(has(ids(turn), 'wrist_plate')).toBe(true)
    expect(has(ids(turn), 'end-drive')).toBe(true)

    expect(has(ids(both), 'track')).toBe(true)
    expect(has(ids(both), 'wrist_plate')).toBe(true)
    expect(has(ids(both), 'coupler')).toBe(true)
    expect(has(ids(both), 'end-drive')).toBe(false)
  })

  it('separates the simulated body from every visual skin', () => {
    const parts = sample([70, 60], 100, [0, 0, 0.1, 0, 0.14, 0.021, 0.021]).parts()
    const real = parts.filter(p => !p.reference).map(p => p.id).sort()
    expect(real).toEqual([
      'bar_0', 'bar_1', 'block', 'finger_l', 'finger_r', 'lift', 'palm',
      'rim-x-1', 'rim-x1', 'rim-y-1', 'rim-y1', 'runner', 'track', 'wrist_plate',
    ])
    for (const part of parts.filter(p => p.reference)) expect(part.reference).toBe(true)
  })

  it('lets the bed and pedestal cover the base, both task points and the tray', () => {
    const body = sample([63, 107, 52], 0, [0, 0, 0, 0, 0.14, 0.021, 0.021]).attempt.assembly
    const task = sample([], 0, [0.14, 0.021, 0.021]).run.result.task
    const bed = mounting(task, body)
    expect(bed.height).toBe(410)
    expect(bed.axisY).toBe(-150)
    expect(bed.x.mid).toBeCloseTo(17)
    expect(bed.x.span).toBeCloseTo(272)
    expect(bed.y.mid).toBeCloseTo(-66)
    expect(bed.y.span).toBeCloseTo(278)
    const [tx, ty] = task.target_mm
    const rim = task.tray_inner_mm / 2 + 4
    expect(bed.x.mid - bed.x.span / 2).toBeLessThanOrEqual(tx - rim)
    expect(bed.x.mid + bed.x.span / 2).toBeGreaterThanOrEqual(tx + rim)
    expect(bed.y.mid - bed.y.span / 2).toBeLessThanOrEqual(ty - rim)
    expect(bed.y.mid + bed.y.span / 2).toBeGreaterThanOrEqual(ty + rim)

    const bare = sample([], 0, [0.14, 0.021, 0.021]).attempt.assembly
    expect(mounting(task, bare)).toMatchObject({ axisY: -92, height: 350 })
  })

  it('refuses a trace from another assembly or cursor', () => {
    const { run, attempt, trace, parts } = sample([170], 0, [0, 0, 0.14, 0.021, 0.021])
    expect(() => chainParts(run.result.task, { ...attempt, id: 'later' }, trace, 0)).toThrow(RangeError)
    expect(() => chainParts(run.result.task, attempt, trace, -1)).toThrow(RangeError)
    expect(() => chainParts(run.result.task, attempt, trace, 51)).toThrow(RangeError)
    trace.axes = ['z', 'left', 'right', 'turn_0', 'wrist']
    expect(() => parts()).toThrow(RangeError)
  })
})
