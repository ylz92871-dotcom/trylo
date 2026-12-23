import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { ChainFields } from './ChainFields'
import { readChainInput } from './input'
import { DEFAULT_CHAIN, type ChainInput } from './types'

afterEach(() => cleanup())

// The four recorded witnesses this editor must express from the untouched
// defaults. They repeat the recorded case inputs verbatim; crosscheck.mjs keeps
// that copy tied to _workspace/artifacts/trylo-body-synthesis-20261212/cases.
const CASES = {
  short: {
    task: { start_mm: [-80, 0], target_mm: [80, 0] },
    resources: { max_link_mm: 62, stroke_mm: 0, hinges: 3 },
  },
  linear: {
    task: { start_mm: [-80, 0], target_mm: [80, 0] },
    resources: { base_mm: [-120, 0], hinges: 0, stroke_mm: 250 },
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
} satisfies Record<string, unknown>

function recorded(raw: unknown): ChainInput {
  const read = readChainInput(raw, 'manual')
  if (!read.ok) throw new Error(`case input rejected at ${read.field}: ${read.reason}`)
  return read.value
}

const SHORT = recorded(CASES.short)
const LINEAR = recorded(CASES.linear)
const RETRY = recorded(CASES.retry)
const BLIND = recorded(CASES.blind)

type Props = {
  initial?: ChainInput
  busy?: boolean
  unavailable?: string | null
  onRun?: ReturnType<typeof vi.fn<[ChainInput], void>>
}

function setup({ initial = DEFAULT_CHAIN, busy = false, unavailable = null,
  onRun = vi.fn<[ChainInput], void>() }: Props = {}) {
  const view = render(<ChainFields initial={initial} busy={busy} unavailable={unavailable} onRun={onRun} />)
  const form = view.container.querySelector('form')
  const details = view.container.querySelector('details')
  if (!form || !details) throw new Error('editor markup is incomplete')
  return { view, form, details, onRun }
}

function conditions(view: ReturnType<typeof render>) {
  const details = view.container.querySelector('details')
  if (!details) throw new Error('conditions are missing')
  if (!details.open) fireEvent.click(details.querySelector('summary')!)
  return details
}

function spin(name: string) {
  return screen.getByRole('spinbutton', { name })
}

function edit(name: string, value: string) {
  const input = screen.getByRole('textbox', { name }) as HTMLInputElement
  fireEvent.change(input, { target: { value } })
  return input
}

function editNumber(name: string, value: string) {
  const input = spin(name)
  fireEvent.change(input, { target: { value } })
  return input
}

function runButton() {
  return screen.getByRole('button', { name: '运行仿真' })
}

// jsdom has no tab engine. Walk the same focusable order a browser uses and
// skip the contents of a closed <details>, whose controls are not reachable.
function tabOrder(view: ReturnType<typeof render>) {
  return [...view.container.querySelectorAll<HTMLElement>('[data-control]')]
    .filter(element => !(element as HTMLButtonElement).disabled)
    .filter(element => {
      const owner = element.closest('details')
      return !owner || owner.open || element.tagName === 'SUMMARY'
    })
    .map(element => element.dataset.control)
}

describe('chain fields first screen', () => {
  it('starts with only the two positions and the run action', () => {
    const { view, details } = setup()
    expect(details.open).toBe(false)
    for (const name of ['起点 X (mm)', '起点 Y (mm)', '目标 X (mm)', '目标 Y (mm)']) {
      expect(screen.getByRole('spinbutton', { name })).toBeVisible()
    }
    expect(runButton()).toBeEnabled()
    expect(tabOrder(view)).toEqual(['startX', 'startY', 'targetX', 'targetY', 'run', 'conditions'])
  })

  it('reproduces the short case from the defaults', () => {
    const { view, onRun } = setup()
    conditions(view)
    editNumber('单杆长度上限 (mm)', '62')
    editNumber('伸缩行程 (mm)', '0')
    fireEvent.click(runButton())
    expect(onRun).toHaveBeenCalledTimes(1)
    expect(onRun).toHaveBeenCalledWith(SHORT)
  })

  it('reproduces the linear case from the defaults', () => {
    const { view, onRun } = setup()
    conditions(view)
    editNumber('安装点 X (mm)', '-120')
    editNumber('安装点 Y (mm)', '0')
    editNumber('转轴数量 (个)', '0')
    editNumber('伸缩行程 (mm)', '250')
    fireEvent.click(runButton())
    expect(onRun).toHaveBeenCalledWith(LINEAR)
  })

  it('reproduces the retry case from the defaults', () => {
    const { view, onRun } = setup()
    conditions(view)
    editNumber('转轴数量 (个)', '2')
    edit('每指限力 (N)', '1')
    editNumber('摩擦倍率', '0.334')
    fireEvent.click(runButton())
    expect(onRun).toHaveBeenCalledWith(RETRY)
  })

  it('reproduces the blind case from the defaults', () => {
    const { view, onRun } = setup()
    conditions(view)
    fireEvent.click(screen.getByRole('checkbox', { name: '遮挡观测' }))
    fireEvent.click(runButton())
    expect(onRun).toHaveBeenCalledWith(BLIND)
  })
})

describe('chain fields submission', () => {
  it('keeps zero stock and an empty grip list instead of restoring defaults', () => {
    const { view, onRun } = setup()
    conditions(view)
    editNumber('杆料总长 (mm)', '0')
    editNumber('单杆长度上限 (mm)', '40')
    editNumber('转轴数量 (个)', '0')
    editNumber('伸缩行程 (mm)', '0')
    edit('每指限力 (N)', '')
    fireEvent.click(runButton())

    expect(onRun).toHaveBeenCalledTimes(1)
    const sent = onRun.mock.calls[0]![0]
    expect(sent.resources).toEqual({
      base_mm: [0, -150], bar_mm: 0, max_link_mm: 40, hinges: 0, stroke_mm: 0,
      opening_mm: 42, pad_friction: 1.1, grip_forces_n: [],
    })
    expect(sent.world).toEqual(DEFAULT_CHAIN.world)
    expect(sent.task).toEqual(DEFAULT_CHAIN.task)

    // The submitted graph must be independent of later edits and defaults.
    edit('每指限力 (N)', '6')
    expect(sent.resources.grip_forces_n).toEqual([])
    expect(DEFAULT_CHAIN.resources.grip_forces_n).toEqual([1, 6, 14])
  })

  it('submits only when asked, never while typing', () => {
    const { view, onRun } = setup()
    conditions(view)
    editNumber('起点 X (mm)', '-60')
    editNumber('目标 Y (mm)', '24')
    editNumber('方块质量 (g)', '90')
    editNumber('摩擦倍率', '0.4')
    edit('每指限力 (N)', '1, 14')
    expect(onRun).not.toHaveBeenCalled()

    fireEvent.click(runButton())
    expect(onRun).toHaveBeenCalledTimes(1)
    expect(onRun.mock.calls[0]![0].task).toMatchObject({
      start_mm: [-60, 0], target_mm: [80, 24], mass_g: 90,
    })
    expect(onRun.mock.calls[0]![0].world).toMatchObject({ friction_scale: 0.4 })
    expect(onRun.mock.calls[0]![0].resources.grip_forces_n).toEqual([1, 14])
  })

  it('keeps an unfinished draft and focuses the first invalid field', () => {
    const { view, onRun } = setup()
    conditions(view)
    const mass = editNumber('方块质量 (g)', '')
    editNumber('杆料总长 (mm)', '420')
    expect(mass).toHaveValue(null)

    fireEvent.submit(view.container.querySelector('form')!)
    expect(onRun).not.toHaveBeenCalled()
    expect(mass).toHaveFocus()
    expect(mass).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('alert')).toHaveTextContent('请填写有效数字，允许 20–200')
    expect(mass).toHaveValue(null)
  })

  it('moves the first error forward as each field is repaired', () => {
    const { view, onRun } = setup()
    conditions(view)
    const mass = editNumber('方块质量 (g)', '')
    const bar = editNumber('杆料总长 (mm)', '')
    fireEvent.click(runButton())
    expect(mass).toHaveFocus()
    expect(onRun).not.toHaveBeenCalled()

    editNumber('方块质量 (g)', '70')
    fireEvent.click(runButton())
    expect(bar).toHaveFocus()
    expect(screen.getByText('请填写有效数字，允许 0–600')).toBeVisible()

    editNumber('杆料总长 (mm)', '360')
    fireEvent.click(runButton())
    expect(onRun).toHaveBeenCalledTimes(1)
    expect(onRun.mock.calls[0]![0].resources.bar_mm).toBe(360)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('reports range and list failures on the offending control', () => {
    const { view } = setup()
    conditions(view)
    const start = editNumber('起点 X (mm)', '1001')
    fireEvent.click(runButton())
    expect(start).toHaveFocus()
    expect(screen.getByRole('alert')).toHaveTextContent('允许 -1000–1000')

    editNumber('起点 X (mm)', '-80')
    const hinges = editNumber('转轴数量 (个)', '-1')
    fireEvent.click(runButton())
    expect(hinges).toHaveFocus()
    expect(screen.getByRole('alert')).toHaveTextContent('请填写不小于 0 的整数')

    editNumber('转轴数量 (个)', '3')
    const grip = edit('每指限力 (N)', 'abc')
    fireEvent.click(runButton())
    expect(grip).toHaveFocus()
    expect(screen.getByRole('alert')).toHaveTextContent('允许 0.1–30')
  })

  it('opens the conditions before focusing a failure inside them', () => {
    const { view, details, onRun } = setup()
    conditions(view)
    const bar = editNumber('杆料总长 (mm)', '')
    fireEvent.click(details.querySelector('summary')!)
    expect(details.open).toBe(false)

    fireEvent.click(runButton())
    expect(details.open).toBe(true)
    expect(bar).toHaveFocus()
    expect(onRun).not.toHaveBeenCalled()
  })

  it('restores the defaults only when that is explicitly requested', () => {
    const { view, onRun } = setup()
    conditions(view)
    editNumber('起点 X (mm)', '-60')
    edit('每指限力 (N)', '')
    expect(screen.getByText('已修改')).toBeVisible()
    expect(spin('起点 X (mm)')).toHaveValue(-60)

    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }))
    expect(spin('起点 X (mm)')).toHaveValue(-80)
    expect(screen.getByRole('textbox', { name: '每指限力 (N)' })).toHaveValue('1, 6, 14')
    expect(screen.getByText('未改动')).toBeVisible()
    expect(onRun).not.toHaveBeenCalled()

    fireEvent.click(runButton())
    expect(onRun).toHaveBeenCalledWith(DEFAULT_CHAIN)
  })

  it('carries a custom seed without dropping task fields the editor does not own', () => {
    const seed: ChainInput = {
      ...DEFAULT_CHAIN,
      task: { ...DEFAULT_CHAIN.task, size_mm: 35, mass_g: 80, tray_inner_mm: 120, rim_mm: 20, hold_ms: 700 },
    }
    const { view, onRun } = setup({ initial: seed })
    conditions(view)
    editNumber('起点 X (mm)', '-64')
    fireEvent.click(runButton())
    expect(onRun.mock.calls[0]![0].task).toEqual({
      start_mm: [-64, 0], target_mm: [80, 0], size_mm: 35, mass_g: 80,
      tray_inner_mm: 120, rim_mm: 20, hold_ms: 700,
    })
  })

  it('reloads the editor when the parent supplies another seed', () => {
    const { view } = setup()
    view.rerender(<ChainFields initial={LINEAR} busy={false} unavailable={null} onRun={vi.fn()} />)
    conditions(view)
    expect(spin('安装点 X (mm)')).toHaveValue(-120)
    expect(spin('转轴数量 (个)')).toHaveValue(0)
    expect(spin('伸缩行程 (mm)')).toHaveValue(250)
  })
})

describe('chain fields states', () => {
  it('freezes the editor while busy and ignores a stray submit', () => {
    const onRun = vi.fn()
    const { view, form } = setup({ busy: true, onRun })
    for (const input of [...screen.getAllByRole('spinbutton'), screen.getByRole('checkbox', { name: '遮挡观测' })]) {
      expect(input).toBeDisabled()
    }
    const run = runButton()
    expect(run).toBeDisabled()
    expect(run).toHaveAttribute('aria-busy', 'true')
    fireEvent.submit(form)
    expect(onRun).not.toHaveBeenCalled()
    expect(view.container.querySelector('form')).toHaveAttribute('aria-busy', 'true')
  })

  it('reports an unavailable environment and still allows preparing a request', () => {
    const onRun = vi.fn()
    const { form } = setup({ unavailable: '本机未安装仿真环境', onRun })
    expect(screen.getByRole('status')).toHaveTextContent('本机未安装仿真环境')
    expect(runButton()).toBeDisabled()
    editNumber('起点 X (mm)', '-40')
    expect(spin('起点 X (mm)')).toHaveValue(-40)
    fireEvent.submit(form)
    expect(onRun).not.toHaveBeenCalled()
  })
})

describe('chain fields layout contract', () => {
  it('keeps every expanded control in the shared physics groups', () => {
    const { view } = setup()
    const details = conditions(view)
    const groups = [...details.querySelectorAll('.physical-chain__section > h3')]
      .map(heading => heading.textContent)
    expect(groups).toEqual(['质量', '安装点', '可用杆料', '转轴与行程', '夹具', '世界扰动'])

    const labels = [...view.container.querySelectorAll('.physical-chain__fields > label')]
    expect(labels.length).toBe(4 + 1 + 2 + 2 + 2 + 3 + 5)
    for (const label of labels) expect(label.querySelector('input')).not.toBeNull()
    expect(view.container.querySelectorAll('[style]')).toHaveLength(0)
  })

  it('walks the tab order from the frozen first screen into the conditions', () => {
    const { view } = setup()
    const details = conditions(view)
    expect(tabOrder(view)).toEqual([
      'startX', 'startY', 'targetX', 'targetY', 'run', 'conditions',
      'mass', 'baseX', 'baseY', 'bar', 'maxLink', 'hinges', 'stroke',
      'opening', 'pad', 'grip', 'offsetX', 'offsetY', 'offsetZ', 'scale', 'blind', 'restore',
    ])
    fireEvent.click(details.querySelector('summary')!)
    expect(tabOrder(view)).toEqual(['startX', 'startY', 'targetX', 'targetY', 'run', 'conditions'])
  })

  it('labels each physics quantity with its unit', () => {
    const { view } = setup()
    conditions(view)
    for (const [name, unit] of [
      ['起点 X', 'mm'], ['目标 Y', 'mm'], ['方块质量', 'g'], ['安装点 Y', 'mm'],
      ['杆料总长', 'mm'], ['单杆长度上限', 'mm'], ['转轴数量', '个'],
      ['伸缩行程', 'mm'], ['夹爪开口', 'mm'], ['夹具偏移 Z', 'mm'],
    ] as const) {
      expect(screen.getByRole('spinbutton', { name: `${name} (${unit})` })).toBeVisible()
    }
    expect(screen.getByRole('textbox', { name: '每指限力 (N)' })).toBeVisible()
    expect(screen.getByRole('spinbutton', { name: '垫片摩擦系数' })).toBeVisible()
    expect(spin('摩擦倍率')).toHaveAccessibleName('摩擦倍率')
    expect(view.container.querySelectorAll('.physical-chain__fields')).toHaveLength(7)
  })
})


