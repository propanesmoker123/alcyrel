import { useState, type FocusEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { choiceIndex } from '../lib/choiceNavigation'

interface Point {
  index: number
  anchor: HTMLElement
}

/** Pointer previews should not move the single keyboard tab stop.
 * Anchor to the top of the drawn bar, not its full-height hit target. */
export function useChartCursor(initial: number) {
  const [hover, setHover] = useState<Point | null>(null)
  const [focus, setFocus] = useState<Point | null>(null)
  const cursor = focus?.index ?? initial
  const point = hover ?? focus
  return {
    active: point?.index ?? initial,
    anchor: point?.anchor,
    group: {
      onKeyDown(event: KeyboardEvent<HTMLElement>) {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        if (event.key === 'Escape' && point) {
          setHover(null)
          setFocus(null)
          event.preventDefault()
          event.stopPropagation()
          return
        }
        const buttons = Array.from(event.currentTarget.querySelectorAll('button'))
        const next = choiceIndex(event.key, buttons.indexOf(event.target as HTMLButtonElement), buttons.length)
        if (next === null) return
        event.preventDefault()
        event.stopPropagation()
        buttons[next].focus()
      },
      onMouseLeave: () => setHover(null),
      onBlur(event: FocusEvent<HTMLElement>) {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocus(null)
      },
    },
    bar(index: number) {
      const locate = (button: HTMLElement) => ({ index, anchor: button.querySelector('i') ?? button })
      return {
        tabIndex: cursor === index ? 0 : -1,
        onMouseEnter: (e: MouseEvent<HTMLButtonElement>) => setHover(locate(e.currentTarget)),
        onFocus(e: FocusEvent<HTMLButtonElement>) {
          if (!e.currentTarget.matches(':focus-visible')) {
            // A click must not pin a hover card after the pointer has left.
            setFocus(null)
            return
          }
          setHover(null)
          setFocus(locate(e.currentTarget))
        },
      }
    },
  }
}
