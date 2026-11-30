import { getCurrentWindow } from '@tauri-apps/api/window'
import { isTauri } from './tauri-detect'

export async function enterSoftwareFullscreen(element: HTMLElement): Promise<{
  browser: boolean
  leave: () => Promise<void>
}> {
  if (isTauri()) {
    const window = getCurrentWindow()
    const wasFullscreen = await window.isFullscreen()
    if (!wasFullscreen) await window.setFullscreen(true)
    return {
      browser: false,
      leave: async () => {
        if (!wasFullscreen) await window.setFullscreen(false)
      },
    }
  }

  await element.requestFullscreen()
  return {
    browser: true,
    leave: async () => {
      if (document.fullscreenElement === element) await document.exitFullscreen()
    },
  }
}
