import { afterEach, describe, expect, it, vi } from 'vitest'
import { enterSoftwareFullscreen } from './software-fullscreen'

const nativeWindow = vi.hoisted(() => ({
  isFullscreen: vi.fn(),
  setFullscreen: vi.fn(),
}))

vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => nativeWindow }))
vi.mock('./tauri-detect', () => ({ isTauri: () => true }))

describe('software workspace fullscreen host', () => {
  afterEach(() => {
    vi.resetAllMocks()
  })

  it('enters system fullscreen and restores windowed mode on exit', async () => {
    nativeWindow.isFullscreen.mockResolvedValue(false)
    const state = await enterSoftwareFullscreen(document.createElement('aside'))
    expect(state.browser).toBe(false)
    await state.leave()
    expect(nativeWindow.setFullscreen.mock.calls).toEqual([[true], [false]])
  })

  it('retains the host fullscreen mode already active before opening the pane', async () => {
    nativeWindow.isFullscreen.mockResolvedValue(true)
    const state = await enterSoftwareFullscreen(document.createElement('aside'))
    await state.leave()
    expect(nativeWindow.setFullscreen).not.toHaveBeenCalled()
  })
})
