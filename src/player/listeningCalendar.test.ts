import { describe, expect, it } from 'vitest'
import { bucketLabel, dateRange, dayMs, listeningWindows, serviceTimeline, untilTomorrow, validSlice, wholeMonth } from './listeningCalendar'
import { createRanker, listeningReport, reportTitle, shareText } from './listeningReport'
import type { ListeningDay } from './stats'

const at = (year: number, month: number, day: number) => Date.UTC(year, month - 1, day) / dayMs
const day = (date: number, seconds = 120, plays = 1): ListeningDay => ({
  day: date,
  services: { vk: { seconds, plays } },
  songs: plays ? [{ title: 'Песня ' + date, artist: 'Группа ' + date, plays }] : undefined,
  hours: seconds ? Array.from({ length: 24 }, (_, i) => i === 17 ? seconds : 0) : undefined,
})

describe('rolling listening archive', () => {
  it('only lists intervals with activity, always keeps the current one and does not change the source', () => {
    const rows = [day(978), day(980), day(981), day(965, 0, 0), day(932, 0, 1), day(1001), day(502)]
    const copy = structuredClone(rows)
    expect(listeningWindows(rows, 7, 1000)).toEqual([
      { from: 994, to: 1000 }, { from: 980, to: 986 }, { from: 973, to: 979 }, { from: 931, to: 937 },
    ])
    expect(listeningWindows(rows, 30, 1000)).toEqual([{ from: 971, to: 1000 }, { from: 911, to: 940 }])
    expect(listeningWindows(rows, 365, 1000)).toEqual([{ from: 636, to: 1000 }])
    expect(rows).toEqual(copy)
  })

  it('partitions all 365 retained days exactly once including the oldest partial window', () => {
    const end = at(2024, 3, 10)
    const days = Array.from({ length: 367 }, (_, i) => day(end + 1 - i))
    for (const period of [7, 30, 365] as const) {
      const windows = listeningWindows(days, period, end)
      const oldest = windows.at(-1)!
      expect(oldest.from).toBe(end - 364)
      const reports = windows.map(w => listeningReport(days, period, w.to, undefined, { ...w, kind: 'partial' }))
      expect(reports.reduce((n, r) => n + r.span, 0)).toBe(365)
      expect(reports.reduce((n, r) => n + r.plays, 0)).toBe(365)
      expect(reports.at(-1)!.span).toBe(365 % period || period)
      if (period !== 365) expect(reports.at(-1)!.delta).toBeNull()
      for (let i = 1; i < windows.length; i++) expect(windows[i - 1].from).toBe(windows[i].to + 1)
    }
  })

  it('accounts for the year and for the exact ends of calendar months', () => {
    const feb = { from: at(2024, 2, 1), to: at(2024, 2, 29) }
    expect(wholeMonth(feb)).toBe(true)
    expect(bucketLabel(feb)).toMatch(/февраль 2024/)
    expect(bucketLabel({ ...feb, to: feb.to - 1 })).toMatch(/1–28 фев.*2024/)
    expect(wholeMonth({ ...feb, to: at(2024, 3, 31) })).toBe(false)
    expect(dateRange({ from: at(2025, 12, 31), to: at(2026, 1, 2) })).toMatch(/2025 — .*2026/)
    expect(dateRange({ from: at(2024, 2, 29), to: at(2024, 2, 29) })).toBe('29 февраля 2024')
  })

  it('computes a single next-day refresh from local calendar time', () => {
    for (const [year, month, date] of [[2024, 1, 29], [2026, 2, 29], [2026, 9, 25], [2026, 11, 31]]) {
      const now = new Date(year, month, date, 0, 15, 11, 960)
      const next = new Date(now.getTime() + untilTomorrow(now))
      expect(+next).toBe(+new Date(year, month, date + 1) + 50)
    }
  })
})

describe('explicit detail for a chart bar', () => {
  const today = at(2024, 3, 12)
  const rows = Array.from({ length: 365 }, (_, i) => day(today - i))

  it('scopes names, platform totals, clock, streak, dates and export together', () => {
    const focus = { from: today - 4, to: today - 4, kind: 'day' as const }
    const result = listeningReport(rows, 30, today, undefined, focus)
    expect(result).toMatchObject({ focus: 'day', span: 1, activeDays: 1, seconds: 120, plays: 1, distinctSongs: 1,
      bestHour: 17, longest: 1, namedPlays: 1, byService: { vk: { seconds: 120, plays: 1 } }, range: '8 марта 2024', delta: null })
    expect(result.hours[17]).toBe(120)
    expect(result.buckets).toHaveLength(1)
    expect(shareText(result, false)).toContain('Мой день')
    expect(shareText(result, false)).not.toMatch(/Группа|Песня|Дней с музыкой/)
    expect(shareText(result, true)).toContain('Песня ' + focus.to)
    expect(shareText(result, true)).not.toContain('Песня ' + today)
  })

  it('keeps partial months distinct, including leap day and the two March bars', () => {
    const base = listeningReport(rows, 365, today)
    const detail = base.buckets.map(b => listeningReport(rows, 365, today, undefined, { from: b.from, to: b.to, kind: 'month' }))
    const feb = detail[11]
    expect(feb.span).toBe(29)
    expect(feb.seconds).toBe(29 * 120)
    expect(feb.buckets).toHaveLength(29)
    expect(reportTitle(feb)).toBe('Мой месяц')
    expect(reportTitle(detail[0])).toBe('Мои дни')
    expect(reportTitle(detail[12])).toBe('Мои дни')
    expect(detail.map(b => b.plays)).toEqual(base.buckets.map(b => b.plays))
    expect(detail[0].range).not.toBe(detail[12].range)
    expect(detail.reduce((n, b) => n + b.seconds, 0)).toBe(base.seconds)
  })

  it('ignores stale, malformed or oversized selections rather than leaking into other dates', () => {
    const from = today - 2
    for (const bad of [today + 1, today - 30, today - .5, NaN]) {
      expect(validSlice(30, today, { from: bad, to: bad, kind: 'day' })).toBeNull()
    }
    expect(validSlice(7, today, { from, to: today, kind: 'day' })).toBeNull()
    expect(validSlice(30, today, { from, to: today, kind: 'month' })).toBeNull()
    expect(validSlice(365, today, { from, to: today, kind: 'month' })).toBeNull()
    expect(listeningReport(rows, 7, today, undefined, { from: today - 9, to: today - 9, kind: 'day' }).span).toBe(7)
  })

  it('never fabricates time, titles or a previous-period comparison for count-only rows', () => {
    const data = [day(today, 0, 4)]
    delete data[0].songs
    const r = listeningReport(data, 7, today, createRanker(), { from: today, to: today, kind: 'day' })
    expect(r).toMatchObject({ bestHour: null, timedSeconds: 0, seconds: 0, plays: 4, namedPlays: 0, delta: null })
    expect(shareText(r, true)).not.toMatch(/Время|№ 1/)
    expect(shareText(r, true)).toContain('Прослушиваний — 4')
  })
})

describe('service overlay', () => {
  it('only uses recorded service time and counts, separately, on dates in view', () => {
    const rows = [day(17), day(19), day(21), day(27)]
    rows[0].services.sc = { seconds: 30, plays: 0 }
    rows[1].services.sc = { seconds: 0, plays: 9 }
    const before = structuredClone(rows)
    const ranges = [{ from: 17, to: 19 }, { from: 20, to: 23 }, { from: 24, to: 26 }]
    expect(serviceTimeline(rows, ranges, 'sc')).toEqual([
      { seconds: 30, plays: 9 }, { seconds: 0, plays: 0 }, { seconds: 0, plays: 0 },
    ])
    expect(serviceTimeline(rows, ranges, 'vk')).toEqual([
      { seconds: 240, plays: 2 }, { seconds: 120, plays: 1 }, { seconds: 0, plays: 0 },
    ])
    expect(serviceTimeline(rows, [], 'youtube')).toEqual([])
    expect(rows).toEqual(before)
  })
  it('preserves fractional values across the two partial months of a rolling year', () => {
    const end = at(2026, 12, 13)
    const rows = Array.from({ length: 365 }, (_, i) => day(end - i, i / 7, 0))
    const year = listeningReport(rows, 365, end)
    const amounts = serviceTimeline(rows, year.buckets, 'vk')
    amounts.forEach((v, i) => expect(v.seconds).toBeCloseTo(year.buckets[i].seconds, 7))
  })
})
