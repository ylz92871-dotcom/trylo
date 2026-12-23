import { describe, expect, it } from 'vitest'
import type { Vec2 } from '../types'
import { makeChainRun } from './fixtures.test-support'
import { chainMaterials } from './materials'
import { DEFAULT_CHAIN, axisNames, type ChainAssembly, type ChainTrace, type ResourceSet } from './types'

// The short case stock from the archived sample: three equal bars of 170/3 mm.
const SHORT_LINK = 56.666666666666664

function stock(overrides: Partial<ResourceSet> = {}): ResourceSet {
  return {
    ...DEFAULT_CHAIN.resources,
    ...overrides,
    base_mm: [...(overrides.base_mm ?? DEFAULT_CHAIN.resources.base_mm)] as Vec2,
    grip_forces_n: [...(overrides.grip_forces_n ?? DEFAULT_CHAIN.resources.grip_forces_n)],
  }
}

function body(linksMm: number[], strokeMm: number): ChainAssembly {
  return {
    base_mm: [0, -150],
    links_mm: [...linksMm],
    stroke_mm: strokeMm,
    grip_force_n: 1,
    pad_friction: 1.1,
    opening_mm: 42,
  }
}

// Minimal recording whose reach joint follows the given millimetre samples.
function stretch(assembly: ChainAssembly, reachMm: number[]): ChainTrace {
  const axes = axisNames(assembly)
  const at = axes.indexOf('reach')
  const template = makeChainRun('linear').traces[0]!.frames[0]!
  return {
    id: '00112233445566778899',
    axes,
    frames: reachMm.map((mm, index) => {
      const joints = axes.map(() => 0)
      joints[at] = mm / 1000
      return { ...template, t_ms: index * 10, joints_si: joints, command_si: [...joints], effort_si: [...joints] }
    }),
  }
}

describe('chain materials', () => {
  it('lists one cut per link in turn order and sums the raw lengths', () => {
    const short = body([SHORT_LINK, SHORT_LINK, SHORT_LINK], 0)
    const result = chainMaterials(short, stock({ max_link_mm: 62, stroke_mm: 0, hinges: 3 }))

    expect(result.cuts).toEqual([SHORT_LINK, SHORT_LINK, SHORT_LINK])
    expect(result.cuts).toHaveLength(axisNames(short).filter(name => name.startsWith('turn_')).length)
    expect(result.usedMm).toBe(170)
    expect(result.leftMm).toBe(250)
    expect(result.hingesLeft).toBe(0)
    expect(result.strokeMm).toBe(0)
    expect(result.peakReachMm).toBeNull()
    expect(result.issues).toEqual([])
  })

  it('never rebuilds the total from rounded per-cut values', () => {
    const rounded = [SHORT_LINK, SHORT_LINK, SHORT_LINK].map(mm => Number(mm.toFixed(2)))
    expect(rounded.reduce((sum, mm) => sum + mm, 0)).toBeCloseTo(170.01, 10)

    const result = chainMaterials(body([SHORT_LINK, SHORT_LINK, SHORT_LINK], 0), stock({ max_link_mm: 62, stroke_mm: 0 }))
    expect(result.usedMm).toBe(170)
    expect(result.leftMm).toBe(250)
  })

  it('returns an empty cut list for a rail-only build and measures its travel', () => {
    const { result, traces } = makeChainRun('linear')
    const assembly = result.attempts[0]!.assembly
    const materials = chainMaterials(assembly, stock({ base_mm: [-120, 0] as Vec2, hinges: 0, stroke_mm: 250 }), traces[0])

    expect(materials.cuts).toEqual([])
    expect(materials.usedMm).toBe(0)
    expect(materials.leftMm).toBe(420)
    expect(materials.hingesLeft).toBe(0)
    expect(materials.strokeMm).toBe(250)
    expect(materials.peakReachMm).toBe(200)
    expect(materials.issues).toEqual([])
  })

  it('keeps the fixed fixture and the level wrist out of cuts and hinge stock', () => {
    const { traces } = makeChainRun('pivot')
    const pivot = body([170], 0)
    expect(axisNames(pivot)).toContain('wrist')

    const materials = chainMaterials(pivot, stock({ hinges: 3 }), traces[0])
    expect(materials.cuts).toEqual([170])
    expect(materials.usedMm).toBe(170)
    expect(materials.hingesLeft).toBe(2)
    expect(materials.peakReachMm).toBe(0)
  })

  it('separates the installed stroke from the travel this run actually used', () => {
    const assembly = body([70], 100)
    const materials = chainMaterials(assembly, stock(), stretch(assembly, [0, 12.5, 37.5, 20]))

    expect(materials.strokeMm).toBe(100)
    expect(materials.peakReachMm).toBe(37.5)
    expect(materials.issues).toEqual([])
  })

  it('keeps retry attempts on separate material accounts', () => {
    const { result, traces } = makeChainRun('retry')
    const [first, second] = result.attempts
    if (!first || !second) throw new Error('missing retry attempts')
    const resources = stock({ hinges: 2, grip_forces_n: [1] })

    const before = chainMaterials(first.assembly, resources, traces[0])
    const after = chainMaterials(second.assembly, resources, traces[1])

    expect([before.usedMm, before.leftMm, before.strokeMm, before.peakReachMm]).toEqual([170, 250, 0, 0])
    expect([after.usedMm, after.leftMm, after.strokeMm, after.peakReachMm]).toEqual([70, 350, 100, 100])
    expect(before.cuts).not.toEqual(after.cuts)
    expect(before.hingesLeft).toBe(after.hingesLeft)
  })

  it('accepts an exact fit and reports the shortfall when the bar is too short', () => {
    const exact = chainMaterials(body([170], 0), stock({ bar_mm: 170 }))
    expect(exact.leftMm).toBe(0)
    expect(exact.issues).toEqual([])

    const short = chainMaterials(body([170], 0), stock({ bar_mm: 169.9 }))
    expect(short.leftMm).toBeCloseTo(-0.1, 9)
    expect(short.issues).toContain('over_bar')
  })

  it('reports cuts below the bearing allowance or above the link limit', () => {
    const minimum = chainMaterials(body([40], 0), stock({ max_link_mm: 40 }))
    expect(minimum.issues).toEqual([])
    expect(chainMaterials(body([39.9], 0), stock()).issues).toContain('cut_too_short')
    expect(chainMaterials(body([50], 0), stock({ max_link_mm: 49.9 })).issues).toContain('cut_too_long')
    expect(chainMaterials(body([Number.NaN], 0), stock()).issues).toContain('invalid_cut')
  })

  it('reports an over-committed hinge inventory', () => {
    const spent = chainMaterials(body([70, 70], 100), stock({ hinges: 1 }))
    expect(spent.hingesLeft).toBe(-1)
    expect(spent.issues).toContain('over_hinges')

    const fitted = chainMaterials(body([40, 40, 40], 0), stock({ hinges: 3 }))
    expect(fitted.hingesLeft).toBe(0)
    expect(fitted.issues).toEqual([])
  })

  it('refuses an unavailable rail and an assembly with nothing fitted', () => {
    const rail = chainMaterials(body([70], 150), stock({ stroke_mm: 100 }))
    expect(rail.strokeMm).toBe(150)
    expect(rail.issues).toContain('stroke_unavailable')

    const empty = chainMaterials(body([], 0), stock())
    expect(empty.cuts).toEqual([])
    expect(empty.leftMm).toBe(420)
    expect(empty.peakReachMm).toBeNull()
    expect(empty.issues).toContain('empty_assembly')
  })

  it('leaves the peak empty without a trace and rejects a mismatched recording', () => {
    const staticSummary = chainMaterials(body([170], 0), stock())
    expect(staticSummary.peakReachMm).toBeNull()
    expect(staticSummary.issues).toEqual([])

    const mismatched = chainMaterials(body([170], 0), stock(), makeChainRun('linear').traces[0])
    expect(mismatched.peakReachMm).toBeNull()
    expect(mismatched.issues).toContain('trace_mismatch')
  })

  it('keeps a recorded but empty trace empty and rejects a broken reach sample', () => {
    const assembly = body([70], 100)
    const empty = chainMaterials(assembly, stock(), { id: '00112233445566778899', axes: axisNames(assembly), frames: [] })
    expect(empty.peakReachMm).toBeNull()
    expect(empty.issues).toContain('trace_empty')

    const broken = stretch(assembly, [0, 10])
    broken.frames[1]!.joints_si[1] = Number.NaN
    const materials = chainMaterials(assembly, stock(), broken)
    expect(materials.peakReachMm).toBeNull()
    expect(materials.issues).toContain('trace_invalid')
  })

  it('does not price the build', () => {
    const result = chainMaterials(body([170], 0), stock())
    expect(Object.keys(result).sort()).toEqual(
      ['cuts', 'hingesLeft', 'issues', 'leftMm', 'peakReachMm', 'strokeMm', 'usedMm'],
    )
    expect(JSON.stringify(result)).not.toMatch(/price|cost|quote|报价/i)
  })

  it('does not alias the assembly links', () => {
    const assembly = body([170], 0)
    const result = chainMaterials(assembly, stock())

    result.cuts[0] = 999
    expect(assembly.links_mm).toEqual([170])

    assembly.links_mm[0] = 123
    expect(result.cuts).toEqual([999])
  })
})
