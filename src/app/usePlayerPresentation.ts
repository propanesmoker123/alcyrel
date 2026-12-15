import { useLayoutEffect, useRef } from 'react'
import { cycleDialogFocus } from '../components/useModalFocus'

type Rect = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>

const sheetSpring = { type: 'spring', stiffness: 280, damping: 33, mass: 0.85 } as const

/** Reversing the same spring lets a quick close or reopen continue from the current position. */
export function playerSheetMotion(open: boolean, still: boolean) {
  const closed = still ? { y: '0%', opacity: 0 } : { y: '100%', opacity: 1 }
  return {
    initial: closed,
    animate: open ? { y: '0%', opacity: 1 } : closed,
    transition: still ? { duration: 0.08 } : sheetSpring,
  }
}

/** Align the large cover's center to its source, independent of the window scale. */
export function coverTransform(from: Rect, to: Rect): string | null {
  if (Math.min(from.width, from.height, to.width, to.height) <= 0) return null
  const dx = from.left - to.left + (from.width - to.width) / 2
  const dy = from.top - to.top + (from.height - to.height) / 2
  return `translate3d(${dx}px,${dy}px,0) scale(${from.width / to.width})`
}

/** Only an opening from the mini cover adds an artwork transition to the sheet. */
export function useCoverEntrance(open: boolean, enabled: boolean) {
  const stage = useRef<HTMLDivElement>(null)
  const wasOpen = useRef(false)
  useLayoutEffect(() => {
    const entering = open && !wasOpen.current
    wasOpen.current = open
    const node = stage.current
    if (!entering || !enabled || !node?.animate) return
    const mini = document.querySelector<HTMLElement>('[data-player-art]')
    if (!mini?.querySelector('img[data-loaded]')) return
    const start = coverTransform(mini.getBoundingClientRect(), node.getBoundingClientRect())
    if (!start) return
    const flight = node.animate([{ transform: start }, { transform: 'none' }], {
      duration: 300, easing: 'cubic-bezier(.22, 1, .36, 1)',
    })
    return () => flight.cancel()
  }, [open, enabled])
  return stage
}

/** Keep other app overlays (menus, equalizer, dialogs) available above Now Playing. */
export function usePlayerFocus(open: boolean, drawerOpen: boolean) {
  const sheet = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const panel = sheet.current
    const parent = panel?.parentElement
    if (!open || !panel || !parent) return
    const previous = document.activeElement
    const background = Array.from(parent.querySelectorAll<HTMLElement>(':scope > nav, :scope > main'))
      .filter(el => !el.inert)
    for (const el of background) el.inert = true
    const focus = panel.querySelector<HTMLElement>('[data-collapse]')
    ;(focus ?? panel).focus({ preventScroll: true })
    const onKey = (event: KeyboardEvent) => cycleDialogFocus(panel, event)
    panel.addEventListener('keydown', onKey)
    return () => {
      panel.removeEventListener('keydown', onKey)
      for (const el of background) el.inert = false
      if (previous instanceof HTMLElement && previous.isConnected && previous !== document.body) {
        previous.focus({ preventScroll: true })
      } else {
        parent.querySelector<HTMLElement>('[data-player-art]')?.focus({ preventScroll: true })
      }
    }
  }, [open])
  useLayoutEffect(() => {
    const panel = sheet.current
    const stage = panel?.querySelector<HTMLElement>('[data-player-stage]')
    if (!open || !drawerOpen || !panel || !stage) return
    const previous = document.activeElement
    stage.inert = true
    const close = panel.querySelector<HTMLElement>('[data-close-side]')
    // A resize can turn an already focused side panel into a drawer. Keep
    // typing, row focus and text selection intact across that breakpoint.
    if (!(previous instanceof HTMLElement && panel.contains(previous) && previous.closest('aside'))) {
      close?.focus({ preventScroll: true })
    }
    return () => {
      stage.inert = false
      if (panel.inert) return
      const active = document.activeElement
      if (active instanceof HTMLElement && active !== close && panel.contains(active) && active.getClientRects().length) return
      const origin = previous instanceof HTMLElement && panel.contains(previous) && previous.getClientRects().length
        ? previous : panel.querySelector<HTMLElement>('[data-collapse]')
      origin?.focus({ preventScroll: true })
    }
  }, [open, drawerOpen])
  return sheet
}
