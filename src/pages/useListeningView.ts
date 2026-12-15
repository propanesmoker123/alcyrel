import { useEffect, useMemo, useRef, useState } from 'react'
import { useWindowVisibility } from '../lib/windowVisibility'
import { listeningWindows, serviceTimeline, untilTomorrow, type CalendarRange } from '../player/listeningCalendar'
import { createRanker, listeningReport, type Period, type Report } from '../player/listeningReport'
import { localDay, summarize, useListening, type ListeningDay } from '../player/stats'
import type { ServiceId } from '../vk/models'

function snapshot() {
  return { days: useListening.getState().days, today: localDay() }
}

/** At most one clock update per second while listening. No interval when
 * idle, no background work while hidden, and no visits to player history. */
function useLocalDays() {
  const visible = useWindowVisibility(state => state.visible)
  const [state, set] = useState(snapshot)
  useEffect(() => {
    if (!visible) return
    let pending = 0, midnight = 0
    const flush = () => {
      window.clearTimeout(pending)
      pending = 0
      const next = snapshot()
      set(before => before.days === next.days && before.today === next.today ? before : next)
    }
    const refresh = () => {
      flush()
      window.clearTimeout(midnight)
      midnight = window.setTimeout(refresh, untilTomorrow())
    }
    const off = useListening.subscribe((next, prev) => {
      if (next.days === prev.days) return
      if (!next.days.length || next.days.length !== prev.days.length) flush()
      else if (!pending) pending = window.setTimeout(flush, 1000)
    })
    refresh()
    window.addEventListener('focus', refresh)
    return () => {
      off()
      window.clearTimeout(pending)
      window.clearTimeout(midnight)
      window.removeEventListener('focus', refresh)
    }
  }, [visible])
  return state
}

type Metric = 'seconds' | 'plays'
type Platform = { id: ServiceId; name: string; color: string }

function useServiceTint(report: Report, overview: Report, rows: ListeningDay[], services: readonly Platform[]) {
  const [preferred, setMetric] = useState<Metric>('seconds')
  const [mark, setMark] = useState<ServiceId | null>(null)
  const [preview, setPreview] = useState<ServiceId | null>(null)
  const metric: Metric = !report.seconds || (preferred === 'plays' && !!report.plays) ? 'plays' : 'seconds'
  const selected = services.find(s => s.id === (mark ?? preview) && report.byService[s.id]?.[metric])
  const timeline = useMemo(() => selected ? serviceTimeline(rows, overview.buckets, selected.id) : null,
    [rows, overview.buckets, selected])
  const pin = (id: ServiceId | null) => {
    setPreview(null)
    setMark(prev => prev === id ? null : id)
  }
  useEffect(() => {
    if (!selected && (preview || mark)) {
      setMark(null)
      setPreview(null)
    }
  }, [selected, mark, preview])
  return { metric, setMetric, selected, mark, pin, setPreview, timeline }
}

export function useListeningView(services: readonly Platform[]) {
  const { days: saved, today } = useLocalDays()
  const [period, setPeriod] = useState<Period>(7)
  const periodRef = useRef<HTMLButtonElement>(null)
  const [age, setAge] = useState(0)
  const [picked, setPicked] = useState<number | null>(null)
  const [expanded, setExpanded] = useState(false)
  // Sort once for each date range. The compact top and the full list share that order.
  const rankBase = useMemo(() => createRanker('all'), [])
  const rankFocus = useMemo(() => createRanker('all'), [picked])
  const days = useMemo(() => saved.filter(d => d.day > today - 365 && d.day <= today), [saved, today])
  const windows = useMemo(() => listeningWindows(days, period, today), [days, period, today])
  const index = Math.max(0, windows.findIndex(w => w.to === today - age))
  const { from, to } = windows[index]
  const overview = useMemo(() => listeningReport(days, period, to, rankBase,
    from > to - period + 1 ? { from, to, kind: 'partial' } : undefined,
  ), [days, period, from, to, rankBase])

  const buckets = useMemo(() => overview.buckets.filter(b => b.plays || b.seconds), [overview])
  const selected = overview.span > 1 ? buckets.find(b => b.from === picked) : undefined
  const report = useMemo(() => selected ? listeningReport(days, period, to, rankFocus, {
    from: selected.from, to: selected.to, kind: period === 365 ? 'month' : 'day',
  }) : overview, [days, period, to, rankFocus, overview, selected])

  const tint = useServiceTint(report, overview, days, services)
  const archived = to !== today
  const focused = !!selected
  const pos = selected ? buckets.indexOf(selected) : -1
  const earlier = focused ? buckets[pos - 1] : windows[index + 1]
  const later = focused ? buckets[pos + 1] : windows[index - 1]
  const changePeriod = (n: Period) => {
    setPeriod(n)
    setPicked(null)
    setAge(0)
  }
  const switchWindow = (next: number) => {
    // When the whole dashboard or the empty-state action disappears, leave
    // keyboard focus on the active period, not on the document body.
    if (!report.activeDays || (!next && !summarize(days, period, today).activeDays)) {
      periodRef.current?.focus()
    }
    setAge(next)
  }
  const go = (range?: CalendarRange) => {
    if (!range) return
    if (focused) setPicked(range.from)
    else switchWindow(today - range.to)
  }
  const reset = () => {
    if (focused) setPicked(null)
    else switchWindow(0)
  }
  const toggle = (target: number) => setPicked(selected?.from === target ? null : target)
  useEffect(() => {
    if (expanded && !days.length) setExpanded(false)
    if (age && !archived) setAge(0)
    if (picked !== null && !focused) setPicked(null)
  }, [age, archived, picked, focused, expanded, days.length])
  return {
    period, periodRef, changePeriod, earlier, later, archived, focused, go, reset, toggle,
    report, overview, days, today, tint, expanded, setExpanded,
  }
}

export type ListeningView = ReturnType<typeof useListeningView>
