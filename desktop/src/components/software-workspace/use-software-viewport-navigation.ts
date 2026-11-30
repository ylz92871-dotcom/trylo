import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type RefObject,
} from 'react'

export function clampSoftwareZoom(value: number): number {
  return Math.max(0.1, Math.min(4, value))
}

export function useSoftwareViewportNavigation(
  viewport: RefObject<HTMLDivElement>,
  image: RefObject<HTMLImageElement>,
  target: string | undefined,
  zoom: 'fit' | number,
  onZoom: (zoom: number) => void,
  panMode: boolean,
) {
  const anchor = useRef<{ x: number; y: number; imageX: number; imageY: number; zoom: number }>()
  const drag = useRef<{ pointer: number; x: number; y: number; left: number; top: number }>()
  const [panning, setPanning] = useState(false)

  useLayoutEffect(() => {
    anchor.current = undefined
  }, [target])
  useLayoutEffect(() => {
    const point = anchor.current
    const area = viewport.current
    const bounds = image.current?.getBoundingClientRect()
    if (!point || !area || !bounds || point.zoom !== zoom) return
    area.scrollLeft += bounds.left + point.imageX * bounds.width - point.x
    area.scrollTop += bounds.top + point.imageY * bounds.height - point.y
    anchor.current = undefined
  }, [image, viewport, zoom])

  useEffect(() => {
    const area = viewport.current
    if (!area || !target) return
    const wheel = (event: WheelEvent): void => {
      if (!event.ctrlKey && !event.metaKey) return
      const element = image.current
      const bounds = element?.getBoundingClientRect()
      if (!element?.naturalWidth || !bounds?.width || !bounds.height) return
      event.preventDefault()
      const prior = anchor.current?.zoom ?? bounds.width / element.naturalWidth
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : 1)
      const next = clampSoftwareZoom(prior * Math.exp(-delta * 0.004))
      if (next === prior) return
      anchor.current = {
        x: event.clientX,
        y: event.clientY,
        imageX: (event.clientX - bounds.left) / bounds.width,
        imageY: (event.clientY - bounds.top) / bounds.height,
        zoom: next,
      }
      onZoom(next)
    }
    area.addEventListener('wheel', wheel, { passive: false })
    return () => area.removeEventListener('wheel', wheel)
  }, [image, viewport, target, onZoom])

  const startPan = (event: PointerEvent<HTMLDivElement>): void => {
    if (!target || (event.button !== 1 && !(panMode && event.button === 0))) return
    event.preventDefault()
    event.stopPropagation()
    const area = event.currentTarget
    area.setPointerCapture(event.pointerId)
    drag.current = {
      pointer: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: area.scrollLeft,
      top: area.scrollTop,
    }
    setPanning(true)
  }
  const movePan = (event: PointerEvent<HTMLDivElement>): void => {
    const start = drag.current
    if (start?.pointer !== event.pointerId) return
    event.currentTarget.scrollLeft = start.left + start.x - event.clientX
    event.currentTarget.scrollTop = start.top + start.y - event.clientY
  }
  const endPan = (event: PointerEvent<HTMLDivElement>): void => {
    if (drag.current?.pointer !== event.pointerId) return
    drag.current = undefined
    setPanning(false)
  }
  return { panning, startPan, movePan, endPan }
}
