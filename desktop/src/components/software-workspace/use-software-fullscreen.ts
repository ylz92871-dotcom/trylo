import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { enterSoftwareFullscreen } from '../../host-adapter/software-fullscreen'

export function useSoftwareFullscreen(panel: RefObject<HTMLElement>) {
  const active = useRef<Awaited<ReturnType<typeof enterSoftwareFullscreen>>>()
  const pending = useRef(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [fullscreenError, setFullscreenError] = useState('')

  useEffect(() => {
    const changed = (): void => {
      if (active.current?.browser && document.fullscreenElement !== panel.current) {
        active.current = undefined
        setFullscreen(false)
      }
    }
    document.addEventListener('fullscreenchange', changed)
    return () => {
      document.removeEventListener('fullscreenchange', changed)
      const previous = active.current
      active.current = undefined
      void previous?.leave().catch(() => {
        // The host window may already be closing during unmount.
      })
    }
  }, [panel])

  const toggleFullscreen = useCallback(async () => {
    const element = panel.current
    if (!element || pending.current) return
    pending.current = true
    setFullscreenError('')
    try {
      if (active.current) {
        await active.current.leave()
        active.current = undefined
        setFullscreen(false)
        return
      }
      const entered = await enterSoftwareFullscreen(element)
      if (panel.current !== element) {
        await entered.leave()
        return
      }
      active.current = entered
      setFullscreen(true)
    } catch (error) {
      if (panel.current === element) setFullscreenError(`无法切换全屏：${String(error)}`)
    } finally {
      pending.current = false
    }
  }, [panel])

  return { fullscreen, fullscreenError, toggleFullscreen }
}
