import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import { movedPosition } from '../player/queue'
import { usePlayer } from '../player/store'
import { HEADER, queueOffset, queueSlot, ROW, rowTop } from './queuePresentation'

interface Drag {
  from: number
  to: number
}

const easing = 'cubic-bezier(.22, 1, .36, 1)'

/** One preview per occupied slot. The player order changes only on a successful drop. */
export function useQueueDrag(
  list: RefObject<HTMLOListElement | null>, order: number[] | undefined, pos: number, still: boolean, enabled: boolean,
) {
  const [drag, setDrag] = useState<Drag | null>(null)
  const cancel = useRef<(() => void) | null>(null)
  const ignoreClick = useRef(false)
  const grabTop = useRef(0)
  const previous = useRef(new Map<string, number>())

  useLayoutEffect(() => {
    // Metadata refreshes leave the same permutation intact. A real queue change invalidates the gesture.
    return () => { cancel.current?.() }
  }, [order, pos, enabled, still])

  const capture = () => {
    const node = list.current
    previous.current.clear()
    if (still || !node) return
    const top = node.getBoundingClientRect().top
    for (const el of node.querySelectorAll<HTMLElement>('[data-flip-id]')) {
      previous.current.set(el.dataset.flipId!, el.getBoundingClientRect().top - top)
    }
  }

  useLayoutEffect(() => {
    const node = list.current
    if (!node) return
    const old = previous.current
    const rows = node.querySelectorAll<HTMLElement>('[data-flip-id]')
    // Read layout first. Only the visible slice is mounted, even on a 100k-song drag.
    const moves: [HTMLElement, number][] = []
    for (const el of rows) {
      const was = old.get(el.dataset.flipId!)
      if (was !== undefined && Math.abs(was - el.offsetTop) > .5) moves.push([el, was - el.offsetTop])
    }
    old.clear()
    for (const el of rows) {
      if (el.dataset.dragging) {
        for (const animation of el.getAnimations()) if (animation.id === 'queue-move') animation.cancel()
        el.style.transform = 'translate3d(0,' + (grabTop.current - el.offsetTop) + 'px,0)'
      } else if (el.style.transform) el.style.transform = ''
    }
    if (still) return
    for (const [el, offset] of moves) {
      if (el.dataset.dragging) continue
      for (const animation of el.getAnimations()) if (animation.id === 'queue-move') animation.cancel()
      el.animate([{ transform: 'translateY(' + offset + 'px)' }, { transform: 'none' }],
        { id: 'queue-move', duration: 220, easing })
    }
  }, [drag, order, pos, still])

  const begin = (e: ReactPointerEvent<HTMLLIElement>, from: number) => {
    if (!enabled || !order || order.length < 2 || !e.isPrimary || e.button !== 0 || cancel.current) return
    const target = e.target as HTMLElement
    if (target.closest('button')) return
    ignoreClick.current = false
    // On touchscreens a swipe still scrolls the list; drag starts only on the handle.
    if (e.pointerType === 'touch' && !target.closest('[data-queue-handle]')) return
    const node = list.current
    const scroller = node?.parentElement
    if (!node || !scroller) return

    const { pointerId, clientX: startX, clientY: startY } = e
    const grab = startY - e.currentTarget.getBoundingClientRect().top
    let y = startY
    let to = from
    let active = false
    let frame = 0

    const project = () => {
      const nextTop = Math.max(0, y - node.getBoundingClientRect().top - grab)
      const next = queueSlot(nextTop + ROW / 2, pos, order.length)
      const previewPos = movedPosition(pos, from, next)
      grabTop.current = Math.min(nextTop, queueOffset(order.length, previewPos) - ROW)
      if (!active || to !== next) {
        capture()
        active = true
        to = next
        setDrag({ from, to })
      } else {
        const row = node.querySelector<HTMLElement>('[data-dragging]')
        if (row) row.style.transform = 'translate3d(0,' + (grabTop.current - rowTop(to, previewPos)) + 'px,0)'
      }
    }

    const tick = () => {
      frame = 0
      const { top, bottom } = scroller.getBoundingClientRect()
      const edge = 46
      const gap = y < top + HEADER + edge ? y - top - HEADER - edge : Math.max(0, y - bottom + edge)
      if (gap) {
        const before = scroller.scrollTop
        scroller.scrollTop += Math.sign(gap) * Math.min(16, Math.ceil(Math.abs(gap) / 4))
        if (scroller.scrollTop !== before) frame = requestAnimationFrame(tick)
      }
      project()
    }

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      if (!active && !frame && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return
      y = ev.clientY
      if (!frame) frame = requestAnimationFrame(tick)
    }
    const finish = (commit: boolean) => {
      if (!cancel.current) return
      cancel.current = null
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('keydown', onKey, true)
      if (frame) cancelAnimationFrame(frame)
      if (commit && frame) project()
      if (!active) return
      ignoreClick.current = true
      capture()
      setDrag(null)
      const player = usePlayer.getState()
      if (commit && to !== from && player.queue?.order === order && player.queue.pos === pos) {
        player.moveInQueue(from, to)
      }
    }
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      y = ev.clientY
      finish(true)
    }
    const onCancel = (ev: PointerEvent) => { if (ev.pointerId === pointerId) finish(false) }
    const onBlur = () => finish(false)
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return
      ev.preventDefault()
      ev.stopImmediatePropagation()
      finish(false)
    }
    cancel.current = onBlur
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('blur', onBlur)
    window.addEventListener('keydown', onKey, true)
  }

  return { drag, begin, capture, ignoreClick }
}
