import { describe, expect, it } from 'vitest'
import { DEFAULT_CHAIN, type ChainInput } from './types'
import { CHAIN_INPUT_LIMITS, readChainInput, type ChainInputSource } from './input'

const TASK = { start_mm: [-80, 0], target_mm: [80, 0] }

// Verbatim `input` objects from
// _workspace/artifacts/trylo-body-synthesis-20261212/cases/*.json.
const REAL_CASES = {
  pivot: { task: { start_mm: [-80, 0], target_mm: [80, 0] } },
  linear: {
    task: { start_mm: [-80, 0], target_mm: [80, 0] },
    resources: { base_mm: [-120, 0], hinges: 0, stroke_mm: 250 },
  },
  polar: {
    task: { start_mm: [-80, 0], target_mm: [80, 0] },
    world: { offset_mm: [4, -3, 2], friction_scale: 0.22 },
  },
  elbow: {
    task: { start_mm: [-80, 0], target_mm: [112, 24] },
    resources: { stroke_mm: 0, hinges: 2 },
  },
  short: {
    task: { start_mm: [-80, 0], target_mm: [80, 0] },
    resources: { max_link_mm: 62, stroke_mm: 0, hinges: 3 },
  },
  retry: {
    task: { start_mm: [-80, 0], target_mm: [80, 0] },
    resources: { grip_forces_n: [1], hinges: 2 },
    world: { friction_scale: 0.334 },
  },
  blind: {
    task: { start_mm: [-80, 0], target_mm: [80, 0] },
    world: { blind: true },
  },
  blocked: {
    task: { start_mm: [-80, 0], target_mm: [80, 0] },
    resources: { bar_mm: 0, stroke_mm: 0 },
  },
  exhausted: {
    task: { start_mm: [-80, 0], target_mm: [80, 0] },
    resources: { hinges: 1, stroke_mm: 0, grip_forces_n: [1] },
    world: { friction_scale: 0.22 },
  },
} as const

function chain(patch: {
  task?: Partial<ChainInput['task']>
  resources?: Partial<ChainInput['resources']>
  world?: Partial<ChainInput['world']>
}): ChainInput {
  return {
    task: { ...DEFAULT_CHAIN.task, ...patch.task },
    resources: { ...DEFAULT_CHAIN.resources, ...patch.resources },
    world: { ...DEFAULT_CHAIN.world, ...patch.world },
  }
}

function accepted(value: unknown, source: ChainInputSource = 'manual'): ChainInput {
  const parsed = readChainInput(value, source)
  if (!parsed.ok) {
    throw new Error(`expected a valid ${source} input, got ${parsed.field}:${parsed.reason}`)
  }
  return parsed.value
}

function rejected(value: unknown, field: string, reason: string, source: ChainInputSource = 'manual') {
  expect(readChainInput(value, source)).toEqual({ ok: false, field, reason })
}

function resources(patch: Record<string, unknown>): Record<string, unknown> {
  return { task: TASK, resources: patch }
}

function task(patch: Record<string, unknown>): Record<string, unknown> {
  return { task: { ...TASK, ...patch } }
}

function world(patch: Record<string, unknown>): Record<string, unknown> {
  return { task: TASK, world: patch }
}

describe('defaults and recorded cases', () => {
  it('completes a minimal request with the worker defaults', () => {
    const parsed = accepted({ task: TASK })
    expect(parsed).toEqual(DEFAULT_CHAIN)
    expect(parsed.task).not.toBe(DEFAULT_CHAIN.task)
    expect(parsed.resources).not.toBe(DEFAULT_CHAIN.resources)
    expect(parsed.world).not.toBe(DEFAULT_CHAIN.world)
  })

  it.each(Object.keys(REAL_CASES) as (keyof typeof REAL_CASES)[])(
    'parses the recorded %s input',
    (name) => {
      const parsed = readChainInput(REAL_CASES[name], 'manual')
      expect(parsed.ok ? 'ok' : `${parsed.field}:${parsed.reason}`).toBe('ok')
    },
  )

  it('keeps the zero-hinge slide from linear', () => {
    expect(accepted(REAL_CASES.linear)).toEqual(chain({
      resources: { base_mm: [-120, 0], hinges: 0, stroke_mm: 250 },
    }))
  })

  it('keeps zero bar and zero stroke from blocked', () => {
    expect(accepted(REAL_CASES.blocked)).toEqual(chain({
      resources: { bar_mm: 0, stroke_mm: 0 },
    }))
  })

  it('keeps the calibrated world from polar while resources stay default', () => {
    expect(accepted(REAL_CASES.polar)).toEqual(chain({
      world: { offset_mm: [4, -3, 2], friction_scale: 0.22 },
    }))
  })
})

describe('zero, false and empty values', () => {
  it('does not replace legal zero counts or an empty grip inventory', () => {
    const parsed = accepted({
      task: TASK,
      resources: { hinges: 0, bar_mm: 0, stroke_mm: 0, grip_forces_n: [] },
      world: { blind: false },
    })
    expect(parsed.resources.hinges).toBe(0)
    expect(parsed.resources.bar_mm).toBe(0)
    expect(parsed.resources.stroke_mm).toBe(0)
    expect(parsed.resources.grip_forces_n).toEqual([])
    expect(parsed.world.blind).toBe(false)
  })

  it('accepts every lower and upper domain bound', () => {
    const extremes = {
      task: { start_mm: [-1000, 1000], target_mm: [1000, -1000], size_mm: 24, mass_g: 200,
        tray_inner_mm: 400, rim_mm: 80, hold_ms: 1 },
      resources: { base_mm: [1000, -1000], bar_mm: 0, max_link_mm: 600, hinges: 0,
        stroke_mm: 600, opening_mm: 20, pad_friction: 0.05, grip_forces_n: [0.1, 30] },
      world: { offset_mm: [-8, 8, 0], friction_scale: 0.01, blind: true },
    }
    expect(accepted(extremes)).toEqual(extremes)
  })

  it('exposes the inclusive limits it enforces', () => {
    expect(CHAIN_INPUT_LIMITS.task.size_mm).toEqual([24, 40])
    expect(CHAIN_INPUT_LIMITS.resources.bar_mm).toEqual([0, 600])
    expect(CHAIN_INPUT_LIMITS.world.offset_mm).toEqual([-8, 8])
  })
})

describe('array ownership', () => {
  it('copies source arrays and never mutates the caller or the defaults', () => {
    const input = {
      task: { start_mm: [-80, 0], target_mm: [80, 0] },
      resources: { base_mm: [1, 2], grip_forces_n: [2, 3] },
      world: { offset_mm: [1, 2, 3] },
    }
    const parsed = accepted(input)
    expect(parsed.task.start_mm).not.toBe(input.task.start_mm)
    expect(parsed.resources.base_mm).not.toBe(input.resources.base_mm)
    expect(parsed.resources.grip_forces_n).not.toBe(input.resources.grip_forces_n)
    expect(parsed.world.offset_mm).not.toBe(input.world.offset_mm)

    input.task.start_mm[0] = 99
    input.resources.grip_forces_n.push(30)
    expect(parsed.task.start_mm).toEqual([-80, 0])
    expect(parsed.resources.grip_forces_n).toEqual([2, 3])

    parsed.resources.base_mm[0] = 9
    parsed.world.offset_mm[0] = 7
    expect(input.resources.base_mm).toEqual([1, 2])
    expect(input.world.offset_mm).toEqual([1, 2, 3])
    expect(DEFAULT_CHAIN.resources.base_mm).toEqual([0, -150])
    expect(DEFAULT_CHAIN.world.offset_mm).toEqual([0, 0, 0])
  })

  it('gives two parses separate default arrays', () => {
    const first = accepted({ task: TASK })
    const second = accepted({ task: TASK })
    first.resources.grip_forces_n.push(30)
    first.task.start_mm[0] = 0
    expect(second.resources.grip_forces_n).toEqual([1, 6, 14])
    expect(second.task.start_mm).toEqual([-80, 0])
    expect(DEFAULT_CHAIN.resources.grip_forces_n).toEqual([1, 6, 14])
  })
})

describe('output handling', () => {
  it('strips a legal output choice only when reading a chat call', () => {
    for (const output of ['summary', 'model'] as const) {
      const parsed = accepted({ ...REAL_CASES.retry, output }, 'chat')
      expect('output' in parsed).toBe(false)
      expect(parsed.resources.grip_forces_n).toEqual([1])
    }
  })

  it('rejects output from the manual experiment envelope', () => {
    rejected({ task: TASK, output: 'model' }, 'output', 'output_not_allowed')
    rejected({ task: TASK, output: 'summary' }, 'output', 'output_not_allowed')
  })

  it('rejects any output value the MCP schema does not allow', () => {
    for (const output of ['capture', 'trace', '', 1, null, undefined]) {
      rejected({ task: TASK, output }, 'output', 'invalid_output', 'chat')
    }
  })
})

describe('explicit null', () => {
  it('rejects null at every level instead of treating it as omitted', () => {
    rejected(null, 'input', 'null_value')
    rejected({ task: null }, 'task', 'null_value')
    rejected({ task: TASK, resources: null }, 'resources', 'null_value')
    rejected({ task: TASK, world: null }, 'world', 'null_value')
    rejected(task({ start_mm: null }), 'task.start_mm', 'null_value')
    rejected({ task: { start_mm: [-80, null], target_mm: [80, 0] } }, 'task.start_mm[1]', 'null_value')
    rejected(task({ size_mm: null }), 'task.size_mm', 'null_value')
    rejected(task({ hold_ms: null }), 'task.hold_ms', 'null_value')
    rejected(resources({ bar_mm: null }), 'resources.bar_mm', 'null_value')
    rejected(resources({ grip_forces_n: null }), 'resources.grip_forces_n', 'null_value')
    rejected(resources({ grip_forces_n: [1, null] }), 'resources.grip_forces_n[1]', 'null_value')
    rejected(world({ offset_mm: null }), 'world.offset_mm', 'null_value')
    rejected(world({ friction_scale: null }), 'world.friction_scale', 'null_value')
    rejected(world({ blind: null }), 'world.blind', 'null_value')
  })
})

describe('finite numbers and domains', () => {
  it('rejects non-finite numbers at every numeric position', () => {
    rejected({ task: { start_mm: [Number.NaN, 0], target_mm: [80, 0] } },
      'task.start_mm[0]', 'not_finite')
    rejected({ task: { start_mm: [-80, 0], target_mm: [Infinity, 0] } },
      'task.target_mm[0]', 'not_finite')
    rejected(task({ size_mm: -Infinity }), 'task.size_mm', 'not_finite')
    rejected(resources({ bar_mm: Number.NaN }), 'resources.bar_mm', 'not_finite')
    rejected(resources({ grip_forces_n: [1, Infinity] }), 'resources.grip_forces_n[1]', 'not_finite')
    rejected(world({ offset_mm: [0, 0, Number.NaN] }), 'world.offset_mm[2]', 'not_finite')
    rejected(world({ friction_scale: Infinity }), 'world.friction_scale', 'not_finite')
  })

  it('rejects coordinates outside the worker radius', () => {
    rejected({ task: { start_mm: [1000.5, 0], target_mm: [80, 0] } },
      'task.start_mm[0]', 'out_of_range')
    rejected({ task: { start_mm: [-80, 0], target_mm: [80, -1001] } },
      'task.target_mm[1]', 'out_of_range')
    rejected(resources({ base_mm: [0, 1001] }), 'resources.base_mm[1]', 'out_of_range')
    rejected(world({ offset_mm: [0, 8.5, 0] }), 'world.offset_mm[1]', 'out_of_range')
  })

  it.each([
    ['task.size_mm', task({ size_mm: 23 }), 23],
    ['task.size_mm', task({ size_mm: 41 }), 41],
    ['task.mass_g', task({ mass_g: 19 }), 19],
    ['task.mass_g', task({ mass_g: 201 }), 201],
    ['task.tray_inner_mm', task({ tray_inner_mm: 19 }), 19],
    ['task.tray_inner_mm', task({ tray_inner_mm: 401 }), 401],
    ['task.rim_mm', task({ rim_mm: 0 }), 0],
    ['task.rim_mm', task({ rim_mm: 81 }), 81],
    ['resources.bar_mm', resources({ bar_mm: -1 }), -1],
    ['resources.bar_mm', resources({ bar_mm: 601 }), 601],
    ['resources.max_link_mm', resources({ max_link_mm: 39 }), 39],
    ['resources.max_link_mm', resources({ max_link_mm: 601 }), 601],
    ['resources.stroke_mm', resources({ stroke_mm: -1 }), -1],
    ['resources.stroke_mm', resources({ stroke_mm: 601 }), 601],
    ['resources.opening_mm', resources({ opening_mm: 19 }), 19],
    ['resources.opening_mm', resources({ opening_mm: 101 }), 101],
    ['resources.pad_friction', resources({ pad_friction: 0.04 }), 0.04],
    ['resources.pad_friction', resources({ pad_friction: 2.01 }), 2.01],
    ['resources.grip_forces_n[0]', resources({ grip_forces_n: [0.09] }), 0.09],
    ['resources.grip_forces_n[0]', resources({ grip_forces_n: [30.1] }), 30.1],
    ['world.friction_scale', world({ friction_scale: 0.009 }), 0.009],
    ['world.friction_scale', world({ friction_scale: 2.01 }), 2.01],
  ])('rejects %s = %s outside its inclusive range', (field, value, _shown) => {
    rejected(value, field, 'out_of_range')
  })

  it('rejects fractional hinges and hold times', () => {
    rejected(resources({ hinges: 2.5 }), 'resources.hinges', 'not_integer')
    rejected(resources({ hinges: -1 }), 'resources.hinges', 'out_of_range')
    rejected(task({ hold_ms: 400.5 }), 'task.hold_ms', 'not_integer')
    rejected(task({ hold_ms: 0 }), 'task.hold_ms', 'out_of_range')
    rejected(task({ hold_ms: 1.5 }), 'task.hold_ms', 'not_integer')
  })

  it('accepts integral hinges and a one-millisecond hold', () => {
    const parsed = accepted({ task: { ...TASK, hold_ms: 1 }, resources: { hinges: 3 } })
    expect(parsed.task.hold_ms).toBe(1)
    expect(parsed.resources.hinges).toBe(3)
  })

  it('rejects pseudo-booleans', () => {
    for (const blind of [0, 1, 'false', 'true', {}, []]) {
      rejected(world({ blind }), 'world.blind', 'invalid_type')
    }
    expect(accepted(world({ blind: true })).world.blind).toBe(true)
  })
})

describe('required shape', () => {
  it('rejects a missing task, start or target even though the default task is full', () => {
    rejected({}, 'task', 'missing_field')
    rejected({ task: {} }, 'task.start_mm', 'missing_field')
    rejected({ task: { start_mm: [-80, 0] } }, 'task.target_mm', 'missing_field')
  })

  it('rejects non-object inputs and non-object sections', () => {
    for (const value of [undefined, 0, '', true, [], 'task']) {
      rejected(value, 'input', 'invalid_type')
    }
    rejected({ task: [] }, 'task', 'invalid_type')
    rejected({ task: TASK, resources: [] }, 'resources', 'invalid_type')
    rejected({ task: TASK, world: [] }, 'world', 'invalid_type')
  })

  it('requires exactly two finite coordinates', () => {
    rejected({ task: { start_mm: [-80], target_mm: [80, 0] } }, 'task.start_mm', 'invalid_length')
    rejected({ task: { start_mm: [-80, 0, 1], target_mm: [80, 0] } },
      'task.start_mm', 'invalid_length')
    rejected({ task: { start_mm: '[-80,0]', target_mm: [80, 0] } },
      'task.start_mm', 'invalid_type')
    rejected({ task: { start_mm: [-80, '0'], target_mm: [80, 0] } },
      'task.start_mm[1]', 'invalid_type')
    rejected(resources({ base_mm: [0, -150, 0] }), 'resources.base_mm', 'invalid_length')
  })
})

describe('extra instructions', () => {
  it.each(['stock', 'verify', 'optimize', 'capture', 'path', 'model', 'program'])(
    'rejects the top-level %s directive',
    (key) => {
      rejected({ task: TASK, [key]: true }, key, 'unknown_field')
    },
  )

  it('rejects extra keys inside each section', () => {
    rejected(task({ stock: {} }), 'task.stock', 'unknown_field')
    rejected(task({ output: 'model' }), 'task.output', 'unknown_field')
    rejected(resources({ optimize: true }), 'resources.optimize', 'unknown_field')
    rejected(resources({ reverse_x: false }), 'resources.reverse_x', 'unknown_field')
    rejected(world({ capture: true }), 'world.capture', 'unknown_field')
    rejected(world({ verify: true }), 'world.verify', 'unknown_field')
  })

  it('rejects the old slider reverse axes in the synthesis world', () => {
    rejected(world({ reverse_x: false }), 'world.reverse_x', 'reverse_not_allowed')
    rejected(world({ reverse_y: true }), 'world.reverse_y', 'reverse_not_allowed')
  })
})
