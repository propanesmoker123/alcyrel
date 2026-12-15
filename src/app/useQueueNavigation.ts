import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { usePlayer } from '../player/store'
import { visibleRowTop } from './queueNavigation'
import { queueSlot, queueWindow, ROW } from './queuePresentation'

interface Destination {
  order: number[]
  index: number
}

/** One tab stop, including when virtualization unmounts the last focused row.
 * Keep the request scoped to the exact order: a replacement list must never
 * inherit a pending keyboard move or take focus away from a different panel. */
export function useQueueNavigation(
  list: RefObject<HTMLOListElement | null>,
  order: number[] | undefined,
  playing: number,
  viewport: { top: number; height: number },
  enabled: boolean,
  match: number | null,
) {
  const count = order?.length ?? 0
  const { start, end } = queueWindow(count, viewport.top, viewport.height)
  const [cursor, setCursor] = useState<Destination | null>(null)
  const pending = useRef<Destination | null>(null)
  const preferred = cursor && cursor.order === order ? cursor.index : playing
  const tabStop = start <= preferred && preferred < end
    ? preferred : queueSlot(viewport.top + ROW, playing, count)

  // Called after a synchronous edit, while React may still show the old order.
  const focusRow = (index: number) => {
    const current = usePlayer.getState().queue?.order
    if (!current || index < 0 || index >= current.length) return
    const target = { order: current, index }
    pending.current = target
    setCursor(target)
  }
  const rememberFocus = (index: number) => {
    if (order && (cursor?.index !== index || cursor.order !== order)) setCursor({ order, index })
  }

  useLayoutEffect(() => {
    const box = list.current?.parentElement
    if (!enabled || !box || match === null || pending.current || list.current?.contains(document.activeElement)) return
    const top = visibleRowTop(match, playing, box.scrollTop, box.clientHeight, true)
    box.scrollTo({ top, behavior: 'instant' })
  }, [list, playing, match, enabled, order])

  useLayoutEffect(() => {
    const target = pending.current
    if (cursor && cursor.order !== order) setCursor(null)
    if (!target) return
    const box = list.current?.parentElement
    if (!enabled || !box || target !== cursor || target.order !== order) {
      pending.current = null
      return
    }
    const top = visibleRowTop(target.index, playing, box.scrollTop, box.clientHeight)
    if (box.scrollTop !== top) box.scrollTo({ top, behavior: 'instant' })
    // A long jump first moves the virtual window. Its scroll observer mounts
    // the destination rows and this effect runs again with the new bounds.
    if (target.index < start || target.index >= end) return
    pending.current = null
    list.current?.querySelector<HTMLElement>('[data-queue-idx="' + target.index + '"]')?.focus({ preventScroll: true })
  }, [cursor, enabled, end, list, order, playing, start])

  return { start, end, tabStop, focusRow, rememberFocus }
}
