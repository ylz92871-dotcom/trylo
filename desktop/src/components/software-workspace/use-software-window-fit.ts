import { useEffect, useRef, type RefObject } from 'react'
import type { SoftwareFrame } from '../../tooling/software-workspace-types'
import type { SoftwareWorkspaceController } from '../../tooling/use-software-workspace'

export function useSoftwareWindowFit(
  viewport: RefObject<HTMLDivElement>,
  frame: SoftwareFrame | undefined,
  preference: string,
  busy: boolean,
  command: SoftwareWorkspaceController['command'],
): void {
  const latestFrame = useRef(frame)
  latestFrame.current = frame
  const lastRequest = useRef('')
  const target = frame && `${frame.sessionId}:${frame.windowId}`
  useEffect(() => {
    lastRequest.current = ''
  }, [preference])

  useEffect(() => {
    const element = viewport.current
    if (!element || !target || busy) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let inFlight = false
    let disposed = false
    const schedule = (): void => {
      if (!disposed && !inFlight && timer === undefined) {
        timer = setTimeout(() => {
          void matchViewport()
        }, 60)
      }
    }
    const matchViewport = async (): Promise<void> => {
      timer = undefined
      const current = latestFrame.current
      if (!current || `${current.sessionId}:${current.windowId}` !== target) return
      const bounds = element.getBoundingClientRect()
      const scale = (current.dpi || 96) / 96
      const size = {
        width: Math.floor(bounds.width * scale),
        height: Math.floor(bounds.height * scale),
      }
      const key = `${target}:${size.width}x${size.height}`
      if (
        !size.width ||
        !size.height ||
        (size.width === current.width && size.height === current.height) ||
        lastRequest.current === key
      )
        return
      // Keep one resize in flight and use the newest pane size on the next pass.
      // A window's own minimum or fixed size may differ from the request.
      lastRequest.current = key
      inFlight = true
      try {
        await command(
          { operation: 'resize', input: { windowId: current.windowId, ...size } },
          current.sessionId,
        )
      } finally {
        inFlight = false
        schedule()
      }
    }
    const observer = new ResizeObserver(schedule)
    observer.observe(element)
    return () => {
      disposed = true
      observer.disconnect()
      clearTimeout(timer)
    }
  }, [viewport, target, busy, command])
}
