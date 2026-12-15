import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { beginScrub, continueScrub, seekKey, unit, type Scrub } from './scrub'

interface Drag {
  id: number
  node: HTMLDivElement
  point: Scrub
}

interface Preview {
  value: number
  dragging: boolean
  fine: boolean
}

export interface ScrubProps {
  trackKey: string | undefined
  /** Two copies in a queue may share the same track key. */
  occurrence?: number
  value: number
  step?: number
  disabled?: boolean
  onChange?: (v: number) => void
  onCommit?: (v: number) => void
  onCancel?: () => void
}

type PointEvent = PointerEvent<HTMLDivElement>

function position(e: PointEvent) {
  const box = e.currentTarget.getBoundingClientRect()
  if (box.width <= 0) return null
  const fine = e.shiftKey || (e.pointerType === 'touch' && (e.clientY < box.top - 36 || e.clientY > box.bottom + 36))
  return { x: (e.clientX - box.left) / box.width, fine }
}

export function useWaveGesture({ trackKey, occurrence, value, step = .02, disabled, onChange, onCommit, onCancel }: ScrubProps) {
  const active = useRef<Drag | null>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [pointerFocused, setPointerFocused] = useState(false)
  const dragging = preview?.dragging ?? false
  const cancelled = useRef(onCancel)
  useLayoutEffect(() => { cancelled.current = onCancel }, [onCancel])

  const cancel = useCallback(() => {
    const drag = active.current
    active.current = null
    setPreview(null)
    if (!drag) return
    if (drag.node.hasPointerCapture(drag.id)) drag.node.releasePointerCapture(drag.id)
    cancelled.current?.()
  }, [])

  useLayoutEffect(cancel, [trackKey, occurrence, disabled, cancel])
  useLayoutEffect(() => {
    if (!dragging) return
    const escape = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || !active.current) return
      e.preventDefault()
      e.stopPropagation()
      cancel()
    }
    const hide = () => { if (document.hidden) cancel() }
    document.addEventListener('keydown', escape, true)
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('blur', cancel)
    return () => {
      document.removeEventListener('keydown', escape, true)
      document.removeEventListener('visibilitychange', hide)
      window.removeEventListener('blur', cancel)
    }
  }, [dragging, cancel])

  const display = (point: Scrub) => {
    setPreview({ dragging: true, value: point.value, fine: point.fine })
    onChange?.(point.value)
  }
  const start = (e: PointEvent) => {
    if (disabled || !e.isPrimary || e.button !== 0 || active.current) return
    const at = position(e)
    if (!at) return
    e.currentTarget.setPointerCapture(e.pointerId)
    setPointerFocused(true)
    const point = beginScrub(at.x, at.fine)
    active.current = { id: e.pointerId, node: e.currentTarget, point }
    display(point)
  }
  const move = (e: PointEvent) => {
    if (disabled || !e.isPrimary) return
    const drag = active.current
    if (drag && drag.id !== e.pointerId) return
    const at = position(e)
    if (!at) return
    if (!drag) {
      if (e.pointerType !== 'touch' && !e.buttons) setPreview({ dragging: false, value: unit(at.x), fine: false })
      return
    }
    drag.point = continueScrub(drag.point, at.x, at.fine)
    display(drag.point)
  }
  const finish = (e: PointEvent) => {
    const drag = active.current
    if (!drag || drag.id !== e.pointerId) return
    const at = position(e)
    if (disabled || !at) { cancel(); return }
    active.current = null
    setPreview(null)
    onCommit?.(continueScrub(drag.point, at.x, at.fine).value)
  }
  const lose = (e: PointEvent) => { if (active.current?.id === e.pointerId) cancel() }
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || active.current || e.ctrlKey || e.metaKey || e.altKey || e.nativeEvent.isComposing) return
    setPointerFocused(false)
    const target = seekKey(value, step, e.key, e.shiftKey)
    if (target === null) return
    e.preventDefault()
    e.stopPropagation()
    setPreview(null)
    onCommit?.(target)
  }
  const handlers = {
    onPointerDown: start, onPointerMove: move, onPointerUp: finish, onPointerCancel: lose, onLostPointerCapture: lose,
    onPointerLeave: () => { if (!active.current) setPreview(null) },
    onBlur: () => { setPointerFocused(false); cancel() },
    onKeyDown: key,
  }
  return { preview, pointerFocused, handlers }
}
