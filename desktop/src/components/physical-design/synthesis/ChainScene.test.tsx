import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeChainRun, type ChainRunKind } from './fixtures.test-support'
import { ChainScene } from './ChainScene'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function points(container: HTMLElement, id: string) {
  return container.querySelector('[data-part="' + id + '"]')?.getAttribute('points')
}

// Sparse but legal motion: the turn, the wrist and the workpiece move with the
// cursor, so any frame-dependent regression changes the projected polygons.
function pivot() {
  const { result, traces } = makeChainRun('pivot')
  const trace = traces[0]!
  trace.frames.forEach((frame, index) => {
    frame.joints_si = [index / 40, -index / 40, 0.06 + index / 1000, 0.02, 0.02]
    frame.block_mm = [index * 2 - 60, 0, 15]
  })
  return { task: result.task, attempt: result.attempts[0]!, trace }
}

function scene(kind: ChainRunKind, attemptIndex = 0, index = 0) {
  const { result, traces } = makeChainRun(kind)
  return { task: result.task, attempt: result.attempts[attemptIndex]!, trace: traces[attemptIndex]!, index }
}

describe('ChainScene', () => {
  it.each(['code', 'work'])('draws the measured chain through the shared scene in %s', mode => {
    const props = pivot()
    const view = (index: number) => <div data-mode={mode}><ChainScene {...props} index={index} /></div>
    const { container, rerender, unmount } = render(view(0))
    const button = (name: string) => screen.getByRole('button', { name })

    const start = points(container, 'block')
    expect(start).toBeTruthy()
    for (const id of ['bar_0', 'pivot-0', 'finger_l', 'finger_r', 'rim-x1']) {
      expect(points(container, id)).toBeTruthy()
    }
    expect(container.innerHTML).not.toMatch(/NaN|Infinity|undefined/)
    expect(container.textContent).toContain('170 mm 转臂')
    expect(container.querySelector('.physical-scene__scale')?.textContent).toMatch(/mm$/)

    fireEvent.click(button('参考结构，不参与仿真'))
    expect(points(container, 'pivot-0')).toBeUndefined()
    expect(points(container, 'block')).toEqual(start)
    fireEvent.click(button('参考结构，不参与仿真'))
    expect(points(container, 'pivot-0')).toBeTruthy()

    const viewport = screen.getByRole('group', { name: /仿真视图，仿真回放/ })
    fireEvent.keyDown(viewport, { key: 'ArrowRight' })
    expect(points(container, 'block')).not.toEqual(start)
    fireEvent.keyDown(viewport, { key: 'Home' })
    expect(points(container, 'block')).toEqual(start)
    fireEvent.keyDown(viewport, { key: '+' })
    expect(points(container, 'block')).not.toEqual(start)
    fireEvent.click(button('复位视角'))
    expect(points(container, 'block')).toEqual(start)

    fireEvent.click(button('夹爪与工件'))
    expect(points(container, 'block')).not.toEqual(start)
    fireEvent.click(button('全机'))
    expect(points(container, 'block')).toEqual(start)

    fireEvent.click(button('运动轨迹'))
    fireEvent.click(button('夹爪与工件'))
    const before = points(container, 'block')
    expect(before).not.toEqual(start)
    rerender(view(12))
    expect(points(container, 'block')).not.toEqual(before)
    expect(button('运动轨迹').getAttribute('aria-pressed')).toBe('true')
    expect(button('夹爪与工件').getAttribute('aria-pressed')).toBe('true')

    unmount()
    expect(container.querySelector('canvas')).toBeNull()
    expect(container.querySelector('[data-part]')).toBeNull()
  })

  it('withdraws geometry with a reason for every stale cursor', () => {
    const props = pivot()
    const { container, rerender } = render(<ChainScene {...props} index={-1} />)
    expect(screen.getByRole('status').textContent).toBe('当前尝试没有这一帧的测量记录')
    expect(container.querySelector('.physical-chain__empty')).toBeTruthy()
    expect(container.querySelector('svg, canvas')).toBeNull()

    rerender(<ChainScene {...props} trace={{ ...props.trace, id: 'old' }} index={0} />)
    expect(screen.getByRole('status').textContent).toBe('轨迹与当前尝试不匹配')

    rerender(<ChainScene {...props} trace={{ ...props.trace, axes: [] }} index={0} />)
    expect(screen.getByRole('status').textContent).toBe('这一帧的关节读数与机构不匹配')

    rerender(<ChainScene {...props} trace={{ ...props.trace, frames: [] }} index={0} />)
    expect(screen.getByRole('status').textContent).toBe('当前尝试没有这一帧的测量记录')

    rerender(<ChainScene {...props} index={1.5} />)
    expect(screen.getByRole('status').textContent).toBe('当前尝试没有这一帧的测量记录')
  })

  it('waits for layout and disconnects its observer on exit', () => {
    const observe = vi.fn()
    const disconnect = vi.fn()
    vi.stubGlobal('ResizeObserver', class { observe = observe; disconnect = disconnect })
    const { container, unmount } = render(<ChainScene {...pivot()} index={0} />)

    expect(observe).toHaveBeenCalledOnce()
    expect(container.querySelector('canvas')).toBeNull()
    expect(container.querySelector('svg.physical-scene__model')).toBeNull()
    unmount()
    expect(disconnect).toHaveBeenCalledOnce()
  })

  it('draws the caller cursor after a remount instead of resuming internally', () => {
    const props = pivot()
    const first = render(<ChainScene {...props} index={33} />)
    const at33 = points(first.container, 'block')
    first.unmount()

    const second = render(<ChainScene {...props} index={0} />)
    expect(points(second.container, 'block')).not.toEqual(at33)
    second.rerender(<ChainScene {...props} index={33} />)
    expect(points(second.container, 'block')).toEqual(at33)
  })

  it('draws slide-only, bar-only and telescopic assemblies with their dimensions', () => {
    const linear = scene('linear', 0, 20)
    const slide = render(<ChainScene task={linear.task} attempt={linear.attempt} trace={linear.trace} index={linear.index} />)
    expect(points(slide.container, 'track')).toBeTruthy()
    expect(points(slide.container, 'bar_0')).toBeUndefined()
    expect(points(slide.container, 'finger_l')).toBeTruthy()
    expect(slide.container.textContent).toContain('直轨 250 mm')
    slide.unmount()

    const retry = scene('retry', 1, 30)
    const telescopic = render(<ChainScene task={retry.task} attempt={retry.attempt} trace={retry.trace} index={retry.index} />)
    expect(points(telescopic.container, 'track')).toBeTruthy()
    expect(points(telescopic.container, 'bar_0')).toBeTruthy()
    expect(telescopic.container.textContent).toContain('70 mm 转臂 · 伸缩 100 mm')
  })
})
