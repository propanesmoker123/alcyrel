import type { Period } from './listeningReport'
import { summarize, type ListeningDay } from './stats'

export interface CalendarRange { from: number; to: number }
export interface ListeningSlice extends CalendarRange { kind: 'day' | 'month' | 'partial' }

export const dayMs = 86_400_000
const short = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'short' })
const month = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', month: 'long', year: 'numeric' })
const full = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' })
export const dayLabel = (day: number) => short.format(day * dayMs).replace(/\.$/, '')

export function dateRange({ from, to }: CalendarRange) {
  const first = new Date(from * dayMs), last = new Date(to * dayMs)
  const y = first.getUTCFullYear(), end = last.getUTCFullYear()
  if (from === to) return full.format(last).replace(/\sг\.$/, '')
  if (y === end && first.getUTCMonth() === last.getUTCMonth()) {
    return first.getUTCDate() + '–' + dayLabel(to) + ' ' + end
  }
  return dayLabel(from) + (y === end ? '' : ' ' + y) + ' — ' + dayLabel(to) + ' ' + end
}

export function wholeMonth(b: CalendarRange) {
  const first = new Date(b.from * dayMs)
  const last = new Date(b.to * dayMs)
  return first.getUTCDate() === 1 && first.getUTCMonth() === last.getUTCMonth() &&
    first.getUTCFullYear() === last.getUTCFullYear() && new Date((b.to + 1) * dayMs).getUTCDate() === 1
}

export function bucketLabel(b: CalendarRange) {
  // A rolling year can start and end in the same month of different years.
  // Never label a partial first or last month as if it were the entire month.
  if (wholeMonth(b)) {
    return month.format(b.from * dayMs).replace(/\sг\.$/, '')
  }
  return dateRange(b)
}

/** The live window is always present. Navigate only to windows with actual
 * listening data. Do not lose the last 1 or 5 days at the retention boundary. */
export function listeningWindows(days: ListeningDay[], period: Period, today: number): CalendarRange[] {
  const offsets = new Set([0])
  if (period !== 365) {
    for (const d of days) {
      const age = today - d.day
      if (!Number.isInteger(age) || age < period || age >= 365) continue
      const offset = Math.floor(age / period)
      if (!offsets.has(offset) && summarize([d], 1, d.day).activeDays) offsets.add(offset)
    }
  }
  return [...offsets].sort((a, b) => a - b).map(offset => {
    const to = today - offset * period
    return { from: Math.max(today - 364, to - period + 1), to }
  })
}

/** Only a valid bar or the retained end of a window may narrow a report. A
 * stale selection (e.g. midnight or another period) falls back to the full view. */
export function validSlice(period: Period, end: number, value?: ListeningSlice) {
  if (!value) return null
  const { from, to, kind } = value
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < end - period + 1 || to > end || from > to) return null
  if (kind === 'partial') return to === end && to - from + 1 < period ? value : null
  if (kind === 'day') return from === to ? value : null
  if (kind !== 'month' || period !== 365) return null
  const first = new Date(from * dayMs), last = new Date(to * dayMs)
  if (first.getUTCFullYear() !== last.getUTCFullYear() || first.getUTCMonth() !== last.getUTCMonth()) return null
  if (from !== end - 364 && first.getUTCDate() !== 1) return null
  return to === end || new Date((to + 1) * dayMs).getUTCDate() === 1 ? value : null
}

/** Use next local midnight instead of assuming that every civil day is 24 hours. */
export function untilTomorrow(now = new Date()) {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  return Math.max(50, next.getTime() - now.getTime() + 50)
}

// Per-track names and clock buckets have no source field. Only colour the
// measured share inside the calendar bars; never attribute songs to a service.
export function serviceTimeline(
  days: ListeningDay[], ranges: readonly CalendarRange[], service: keyof ListeningDay['services'],
) {
  const values = ranges.map(() => ({ seconds: 0, plays: 0 }))
  for (const day of days) {
    const source = day.services[service]
    if (!source) continue
    const index = ranges.findIndex(r => day.day >= r.from && day.day <= r.to)
    if (index < 0) continue
    values[index].seconds += source.seconds
    values[index].plays += source.plays
  }
  return values
}
