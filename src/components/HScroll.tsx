import { ChevronLeft, ChevronRight } from 'lucide-react'
import { type RefObject, useCallback, useLayoutEffect, useState } from 'react'
import { columnTarget, wheelPixels, wheelStep } from '../lib/hscroll'
import s from './cards.module.css'

function scrollBehavior(): ScrollBehavior {
  return document.documentElement.hasAttribute('data-low-power') || window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ? 'instant' : 'smooth'
}

/** One column: the first item's width plus the gap between items. */
function columnWidth(el: HTMLElement): number {
  const first = el.firstElementChild as HTMLElement | null
  if (!first) return el.clientWidth
  const gap = Number.parseFloat(getComputedStyle(el).columnGap) || 0
  return first.getBoundingClientRect().width + gap
}

export interface HorizontalScroll {
  edges: { start: boolean; end: boolean }
  /** Page left or right (arrow buttons). */
  page(dir: 1 | -1): void
  /** Re-measure after the content changed. */
  refresh(): void
}

/**
 * The mouse wheel over a horizontal strip moves it column by column; once the strip is at its
 * end, the wheel scrolls the page again, so nothing ever traps it.
 */
export function useHorizontalScroll(ref: RefObject<HTMLElement | null>, cardWidth?: number): HorizontalScroll {
  const [edges, setEdges] = useState({ start: true, end: false })

  const refresh = useCallback(() => {
    const el = ref.current
    if (!el) return
    const max = Math.max(0, el.scrollWidth - el.clientWidth)
    const start = el.scrollLeft < 4
    const end = el.scrollLeft >= max - 4
    setEdges((prev) => (prev.start === start && prev.end === end ? prev : { start, end }))
  }, [ref])

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    let acc = 0
    let target: number | null = null
    let settle: ReturnType<typeof setTimeout> | undefined
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return
      const px = wheelPixels(e, el.clientWidth)
      if (px === 0) return
      const max = Math.max(0, el.scrollWidth - el.clientWidth)
      const from = target ?? el.scrollLeft
      if (max <= 0 || (px > 0 && from >= max - 2) || (px < 0 && from <= 2)) {
        acc = 0
        return
      }
      e.preventDefault()
      const step = wheelStep(acc, px)
      acc = step.acc
      if (step.dir === 0) return
      target = columnTarget(from, step.dir, columnWidth(el), max)
      el.scrollTo({ left: target, behavior: scrollBehavior() })
      clearTimeout(settle)
      settle = setTimeout(() => (target = null), 450)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    el.addEventListener('scroll', refresh, { passive: true })
    const resize = () => {
      // Round to a whole number of visible sleeves for all carousel sizes.
      // Do this only on resize, not in the wheel/scroll handlers.
      if (cardWidth) {
        const style = getComputedStyle(el)
        const gap = Number.parseFloat(style.columnGap) || 0
        const width = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
        const columns = Math.max(1, Math.round((width + gap) / (cardWidth + gap)))
        el.style.setProperty('--columns', String(columns))
      }
      refresh()
    }
    // Changing the column count resizes the covers. Commit after observer
    // delivery, at most once per frame, so the resize cannot feed itself.
    let frame = 0
    const ro = new ResizeObserver(() => {
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0
        resize()
      })
    })
    ro.observe(el)
    resize()
    return () => {
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('scroll', refresh)
      ro.disconnect()
      cancelAnimationFrame(frame)
      clearTimeout(settle)
    }
  }, [ref, refresh, cardWidth])

  const page = useCallback(
    (dir: 1 | -1) => {
      const el = ref.current
      el?.scrollBy({ left: dir * el.clientWidth * 0.85, behavior: scrollBehavior() })
    },
    [ref],
  )

  return { edges, page, refresh }
}

/** Don't flash disabled arrows over a short shelf while covers load or the window grows. */
export function EdgeArrows({ scroll, middle }: { scroll: HorizontalScroll; middle?: boolean }) {
  if (scroll.edges.start && scroll.edges.end) return null
  const place = middle ? s.arrowMiddle : ''
  return (
    <>
      <button type="button" className={`${s.arrow} ${s.prev} ${place}`} aria-label="Назад" disabled={scroll.edges.start} onClick={() => scroll.page(-1)}>
        <ChevronLeft size={20} strokeWidth={2.4} />
      </button>
      <button type="button" className={`${s.arrow} ${s.next} ${place}`} aria-label="Вперёд" disabled={scroll.edges.end} onClick={() => scroll.page(1)}>
        <ChevronRight size={20} strokeWidth={2.4} />
      </button>
    </>
  )
}
