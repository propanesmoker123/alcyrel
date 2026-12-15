import { useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react'
import { coverFrame, nextStep, normalLens, panLens, pinchLens, resizeLens, wheelScale, zoomAt,
  type Lens, type LensFrame, type Point, type Size } from './coverLens'

interface Contact { origin: Point; at: Point }

/** A short-lived lens for exactly one loaded cover. No global pointer handler,
 * polling, second image request or canvas copy, including at a high zoom. */
export function useCoverLens(image: Size | null) {
  const surface = useRef<HTMLButtonElement>(null)
  const [frame, setFrame] = useState<LensFrame | null>(null)
  const [lens, setLens] = useState(normalLens)
  const [dragging, setDragging] = useState(false)
  const current = useRef({ lens: normalLens, frame: null as LensFrame | null })
  const contacts = useRef(new Map<number, Contact>())
  const moved = useRef(false)
  const paint = useRef<number | null>(null)
  const commit = (next: Lens, immediate = false) => {
    const previous = current.current.lens
    if (previous.scale === next.scale && next.x === previous.x && next.y === previous.y) return
    current.current.lens = next
    if (immediate) setLens(next)
    else if (paint.current === null) {
      paint.current = requestAnimationFrame(() => { paint.current = null; setLens(current.current.lens) })
    }
  }
  const cursor = (clientX: number, clientY: number) => {
    const rect = surface.current!.getBoundingClientRect()
    return { x: clientX - rect.x - rect.width / 2, y: clientY - rect.y - rect.height / 2 }
  }
  const cancel = () => {
    if (contacts.current.size) moved.current = true
    contacts.current.clear()
    setDragging(false)
  }
  useLayoutEffect(() => {
    const element = surface.current
    if (!element || !image) return
    const resize = () => {
      const next = coverFrame({ width: element.clientWidth, height: element.clientHeight }, image)
      if (!next) return
      const old = current.current.frame
      if (old?.view.width === next.view.width && old?.view.height === next.view.height) return
      cancel()
      current.current.frame = next
      setFrame(next)
      if (old) commit(resizeLens(current.current.lens, old, next), true)
    }
    const wheel = (event: WheelEvent) => {
      const view = current.current
      if (!view.frame || event.altKey || event.ctrlKey || event.metaKey || contacts.current.size || !event.deltaY) return
      event.preventDefault()
      event.stopPropagation()
      const next = wheelScale(view.lens.scale, event.deltaY, event.deltaMode)
      commit(zoomAt(view.lens, next, view.frame, cursor(event.clientX, event.clientY)))
    }
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(element)
    element.addEventListener('wheel', wheel, { passive: false })
    window.addEventListener('blur', cancel)
    return () => {
      if (paint.current !== null) cancelAnimationFrame(paint.current)
      paint.current = null
      observer.disconnect()
      element.removeEventListener('wheel', wheel)
      window.removeEventListener('blur', cancel)
    }
  }, [image])

  function down(event: PointerEvent<HTMLButtonElement>) {
    if (event.button !== 0 || !current.current.frame) return
    const points = contacts.current
    if (points.size >= 2 || (points.size && event.pointerType !== 'touch')) return
    moved.current = points.size > 0
    const at = cursor(event.clientX, event.clientY)
    points.set(event.pointerId, { at, origin: at })
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  function move(event: PointerEvent<HTMLButtonElement>) {
    const view = current.current
    const points = contacts.current
    const contact = points.get(event.pointerId)
    if (!contact || !view.frame) return
    const at = cursor(event.clientX, event.clientY)
    if (!moved.current && Math.hypot(contact.origin.x - at.x, contact.origin.y - at.y) < 4) return
    moved.current = true
    setDragging(true)
    const previous = contact.at
    contact.at = at
    if (points.size === 1) commit(panLens(view.lens, at.x - previous.x, at.y - previous.y, view.frame))
    else {
      const other = Array.from(points.values()).find(p => p !== contact)!.at
      commit(pinchLens(view.lens, [previous, other], [at, other], view.frame))
    }
  }
  function release(event: PointerEvent<HTMLButtonElement>) {
    if (!contacts.current.delete(event.pointerId)) return
    if (event.type === 'pointercancel') moved.current = true
    if (!contacts.current.size) setDragging(false)
  }
  const reset = () => { cancel(); commit(normalLens, true) }
  const step = (direction: number) => {
    const view = current.current
    if (view.frame) commit(zoomAt(view.lens, nextStep(view.lens.scale, direction), view.frame), true)
  }
  const shift = (dx: number, dy: number) => {
    const view = current.current
    if (view.frame) commit(panLens(view.lens, dx, dy, view.frame), true)
  }
  const tap = (event: MouseEvent, close: () => void) => {
    if (moved.current && event.detail) return
    if (current.current.lens.scale === 1) close()
    else reset()
  }
  return {
    surface, frame, lens, dragging, reset, step, shift, tap,
    gestures: { onPointerDown: down, onPointerMove: move, onPointerUp: release, onPointerCancel: release, onLostPointerCapture: release },
  }
}
