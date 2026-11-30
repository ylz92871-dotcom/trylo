import { useLayoutEffect, useRef, useState } from 'react'

const INITIAL_IMMEDIATE_CHARS = 12
const DELTA_IMMEDIATE_CHARS = 6
const MIN_CHARS_PER_SEC = 48
const CATCHUP_RATE = 12
const MAX_FRAME_DT_MS = 50
const MAX_REVEAL_MS = 160

const reduceMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true

type RevealSchedule = { frame: number | null; timer: number | null }

function cancelReveal(schedule: RevealSchedule): void {
  if (schedule.frame !== null) cancelAnimationFrame(schedule.frame)
  if (schedule.timer !== null) window.clearTimeout(schedule.timer)
  schedule.frame = null
  schedule.timer = null
}

// Never cut a received UTF-16 surrogate pair in half during a frame.
function safePrefix(text: string, length: number): string {
  const end = Math.max(0, Math.min(text.length, length))
  if (end === 0) return ''
  const code = text.charCodeAt(end - 1)
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? end - 1 : end)
}

function initialText(text: string, streaming: boolean): string {
  if (!streaming || reduceMotion() || text.length <= INITIAL_IMMEDIATE_CHARS) return text
  return safePrefix(text, INITIAL_IMMEDIATE_CHARS)
}

/**
 * Smooth 60fps adaptive character reveal over received stream bytes.
 * Small native-cadence tokens (<= 6 chars) land with zero artificial lag,
 * while larger network/relay bursts glide smoothly across animation frames
 * and are guaranteed to flush within 160ms even if rAF is suspended.
 */
export function useStreamedText(id: string, text: string, streaming: boolean): string {
  const [view, setView] = useState(() => ({ id, text: initialText(text, streaming) }))
  const state = useRef({
    id,
    target: text,
    shown: view.text,
    carry: 0,
    startedAt: 0,
    lastTickAt: 0,
    frame: null as number | null,
    timer: null as number | null,
  })

  useLayoutEffect(() => {
    const current = state.current
    const show = (value: string) => {
      if (current.shown === value && current.id === view.id) return
      current.shown = value
      setView({ id: current.id, text: value })
    }
    const flush = () => {
      cancelReveal(current)
      current.carry = 0
      show(current.target)
    }

    if (current.id !== id || current.shown.length === 0 || !text.startsWith(current.shown)) {
      cancelReveal(current)
      current.id = id
      current.carry = 0
      current.target = text
      show(initialText(text, streaming))
    } else {
      current.target = text
    }

    const backlog = current.target.length - current.shown.length
    if (!streaming || reduceMotion() || backlog <= 0) {
      flush()
      return
    }

    // Native token-by-token arrivals (<= 6 chars) when idle land immediately;
    // any larger burst glides smoothly at 60fps.
    if (current.frame === null && current.timer === null && backlog <= DELTA_IMMEDIATE_CHARS) {
      flush()
      return
    }

    // Already animating: updated `current.target` is picked up on the next frame,
    // while keeping the bounded safety deadline intact.
    if (current.timer !== null) {
      if (performance.now() - current.startedAt >= MAX_REVEAL_MS) flush()
      return
    }

    current.startedAt = performance.now()
    current.lastTickAt = current.startedAt

    const tick = (now: number) => {
      const remaining = current.target.length - current.shown.length
      if (remaining <= 0 || reduceMotion() || now - current.startedAt >= MAX_REVEAL_MS) {
        flush()
        return
      }
      const dt = Math.min(MAX_FRAME_DT_MS, Math.max(8, now - current.lastTickAt))
      current.lastTickAt = now
      const charsPerSec = Math.max(MIN_CHARS_PER_SEC, remaining * CATCHUP_RATE)
      current.carry += (charsPerSec * dt) / 1000
      const step = Math.floor(current.carry)
      if (step >= 1) {
        current.carry -= step
        const nextLen = Math.min(current.target.length, current.shown.length + step)
        show(safePrefix(current.target, nextLen))
      }
      if (current.shown.length >= current.target.length) {
        cancelReveal(current)
        return
      }
      current.frame = requestAnimationFrame(tick)
    }

    current.frame = requestAnimationFrame(tick)
    // A hidden or occluded WebView can suspend rAF; flush all received text within 160ms anyway.
    current.timer = window.setTimeout(flush, MAX_REVEAL_MS)
  }, [id, text, streaming, view.id])

  useLayoutEffect(() => {
    const current = state.current
    return () => cancelReveal(current)
  }, [])

  if (!streaming || reduceMotion()) return text
  return view.id === id && text.startsWith(view.text) ? view.text : initialText(text, streaming)
}
