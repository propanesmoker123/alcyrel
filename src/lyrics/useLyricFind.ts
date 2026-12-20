import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useFindResults, usePanelFind } from '../components/PanelFind'
import { scrollWithin } from '../lib/scrollWithin'
import type { LyricsLine } from '../vk/models'
import { lineFindPlan } from './lineFind'

type PanelRef = RefObject<HTMLDivElement | null>

function firstInView(box: HTMLElement, list: HTMLElement) {
  const rows = list.querySelectorAll<HTMLElement>('[data-line]')
  const edge = box.getBoundingClientRect().top + 8
  let lo = 0, hi = rows.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (rows[mid].getBoundingClientRect().bottom <= edge) lo = mid + 1
    else hi = mid
  }
  return Number(rows[lo]?.dataset.line ?? 0)
}

export function useLyricFind(
  enabled: boolean, lines: LyricsLine[], playingLine: number, manual: boolean, list: PanelRef, scroll: PanelRef,
) {
  const finder = usePanelFind(enabled && lines.length > 0, scroll)
  const { open, query, close } = finder
  const [origin, setOrigin] = useState(0)
  const saved = useRef<{ top: number; manual: boolean; rows: LyricsLine[] } | null>(null)
  const cache = useMemo(() => new WeakMap<LyricsLine, string>(), [lines])
  const plan = useMemo(() => lineFindPlan(lines, query, cache), [lines, query, cache])
  const results = useFindResults(plan, origin)
  const first = results.selected
  const last = first !== null && plan ? plan.last(first) : -1

  useLayoutEffect(() => {
    const box = scroll.current, rows = list.current
    if (!box || !rows) return
    if (open) {
      // Freeze the starting position so the next sung line does not hijack
      // the result while the listener refines the phrase.
      if (saved.current?.rows === lines) return
      saved.current = { top: box.scrollTop, manual, rows: lines }
      setOrigin(manual ? firstInView(box, rows) : Math.max(0, playingLine))
    } else {
      if (saved.current?.manual && saved.current.rows === lines) box.scrollTop = saved.current.top
      saved.current = null
    }
  }, [open, lines, playingLine, manual, list, scroll])

  // Mark the existing elements, never re-tokenize or remount the words that
  // the audio clock is painting. This also works for ordinary paragraphs.
  useLayoutEffect(() => {
    const box = scroll.current, rows = list.current
    if (!open || !box || !rows || first === null || last < first) return
    const selected: HTMLElement[] = []
    for (let i = first; i <= last; i++) {
      const row = rows.querySelector<HTMLElement>('[data-line="' + i + '"]')
      if (!row) continue
      row.dataset.lyricMatch = i === first ? 'start' : 'continuation'
      selected.push(row)
    }
    const lead = selected[0]
    if (!lead) return
    const reveal = () => scrollWithin(lead, lead.offsetHeight > box.clientHeight * .82 ? 'start' : 'center', false)
    reveal()
    const size = new ResizeObserver(reveal)
    size.observe(box)
    size.observe(lead)
    return () => {
      size.disconnect()
      for (const row of selected) delete row.dataset.lyricMatch
    }
  }, [open, lines, first, last, list, scroll])

  const leave = useCallback(() => {
    if (!saved.current) return
    saved.current = null
    close(false)
  }, [close])
  const focusLine = (index: number) => {
    const row = list.current?.querySelector<HTMLElement>('[data-line="' + index + '"]')
    row?.focus({ preventScroll: true })
  }
  const name = first === null ? undefined : lines.slice(first, last + 1).map(row => row.text).join(' ')
  return { finder, results, name, leave, focusLine }
}
