import { formatLongDuration } from '../lib/format'
import { dateRange, dayMs, validSlice, wholeMonth, type ListeningSlice } from './listeningCalendar'
export { dayLabel } from './listeningCalendar'
import type { Track } from '../vk/models'
import { listeningTrackTitle, localDay, summarize, type ListeningDay, type SongCount } from './stats'

export const periods = { 7: 'Неделя', 30: 'Месяц', 365: 'Год' } as const
export type Period = keyof typeof periods
export type Report = ReturnType<typeof listeningReport>

const dateStyle = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', ...options })
const week = dateStyle({ weekday: 'short' })
const month = dateStyle({ month: 'short' })
export const duration = (sec: number) => sec > 0 && sec < 1 ? '< 1 с' : sec < 60 ? Math.floor(sec) + ' с' : formatLongDuration(sec)
export const periodTitle = (period: Period) => ({ 7: 'Моя неделя', 30: 'Мой месяц', 365: 'Мой год' })[period]
const normal = (s: string) => s.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ')
export const rankedSongKey = (artist: string, title: string) => JSON.stringify([normal(artist), normal(title)])

export type RecentArt = readonly (Pick<Track, 'artist' | 'title' | 'subtitle' | 'cover'> &
  Partial<Pick<Track, 'service' | 'artists' | 'channelId' | 'channelAvatar'>>)[]

/** The recent history already contains cover URLs, newest first. Do not fetch metadata. */
export function recentSongCovers(history: RecentArt, wanted?: { keys: ReadonlySet<string>; artists: ReadonlySet<string> }) {
  const covers = new Map<string, string>()
  for (const t of history) {
    if (wanted && covers.size === wanted.keys.size) break
    // Very old history records are validated by ID, not by metadata shape.
    if (typeof t.artist !== 'string' || !t.artist.trim() || typeof t.title !== 'string' || !t.title.trim()) continue
    if (!t.cover || (wanted && !wanted.artists.has(normal(t.artist)))) continue
    const key = rankedSongKey(t.artist, listeningTrackTitle({ title: t.title, subtitle: typeof t.subtitle === 'string' ? t.subtitle : undefined }))
    if (covers.has(key) || (wanted && !wanted.keys.has(key))) continue
    const cover = [t.cover.s, t.cover.m].find(url =>
      typeof url === 'string' && /^(https?:\/\/|data:image\/)/i.test(url) && !/default_avatar/i.test(url))
    if (cover) covers.set(key, cover)
  }
  return covers
}

/** A page shows at most eight covers. Scan recent entries first; if a song
 * is much older, continue in small batches without indexing the full library.
 * A lookup is local to this history snapshot and never replaces a newer hit. */
export function rankedCoverLookup(history: RecentArt, songs: readonly Pick<Track, 'artist' | 'title'>[]) {
  const keys = new Set(songs.map(song => rankedSongKey(song.artist, song.title)))
  const artists = new Set(songs.map(song => normal(song.artist)))
  const covers = new Map<string, string>()
  let offset = 0
  function step() {
    if (!keys.size || offset >= history.length) return true
    const end = Math.min(history.length, offset + 128)
    const slice = offset === 0 && end === history.length ? history : history.slice(offset, end)
    for (const [key, src] of recentSongCovers(slice, { keys, artists })) {
      covers.set(key, src)
      keys.delete(key)
    }
    offset = end
    return !keys.size || offset >= history.length
  }
  return { covers, step }
}

/** Give remaining whole percentage points to the largest fractional shares. */
export function servicePercentages(seconds: number[]) {
  const total = seconds.reduce((sum, n) => sum + n, 0)
  if (!total) return seconds.map(() => 0)
  const exact = seconds.map((n) => n * 100 / total)
  const shares = exact.map(Math.floor)
  const remaining = 100 - shares.reduce((sum, n) => sum + n, 0)
  const order = exact.map((n, i) => ({ i, fraction: n - shares[i] })).sort((a, b) => b.fraction - a.fraction)
  for (const { i } of order.slice(0, remaining)) shares[i]++
  return shares
}

function rank(days: ListeningDay[], all = false) {
  const songs = new Map<string, SongCount>()
  const artists = new Map<string, { artist: string; plays: number }>()
  for (const day of days) {
    for (const s of day.songs ?? []) {
      if (!s.title.trim() || !Number.isSafeInteger(s.plays) || s.plays < 1) continue
      const artist = normal(s.artist)
      // A length prefix keeps pairs unambiguous without serialising every row.
      const key = artist.length + ':' + artist + normal(s.title)
      const song = songs.get(key)
      if (song) song.plays += s.plays
      else songs.set(key, { artist: s.artist, title: s.title, plays: s.plays })
      if (!artist) continue
      const row = artists.get(artist)
      if (row) row.plays += s.plays
      else artists.set(artist, { artist: s.artist, plays: s.plays })
    }
  }
  const byPlays = (a: { plays: number }, b: { plays: number }) => b.plays - a.plays
  const sortedSongs = [...songs.values()].sort(byPlays)
  const sortedArtists = [...artists.values()].sort(byPlays)
  return {
    songs: all ? sortedSongs : sortedSongs.slice(0, 5),
    artists: all ? sortedArtists : sortedArtists.slice(0, 5),
    namedPlays: sortedSongs.reduce((sum, item) => sum + item.plays, 0),
    distinctSongs: songs.size,
    distinctArtists: artists.size,
  }
}

// A clock tick changes service totals, but only a counted play replaces a day's songs.
// Keep this cache local to the open statistics page.
export function createRanker(mode: 'summary' | 'all' = 'summary') {
  let previous: ListeningDay['songs'][] = []
  let ranking = rank([])
  return (selected: ListeningDay[]) => {
    if (selected.length !== previous.length || selected.some((d, i) => previous[i] !== d.songs)) {
      previous = selected.map((d) => d.songs)
      ranking = rank(selected, mode === 'all')
    }
    return ranking
  }
}

export function listeningReport(
  days: ListeningDay[], period: Period, end = localDay(), rankSongs = rank, filter?: ListeningSlice,
) {
  const slice = validSlice(period, end, filter)
  const today = slice?.to ?? end
  const start = slice?.from ?? end - period + 1
  const span = today - start + 1
  const selected = days.filter((d) => d.day >= start && d.day <= today)
  const totals = summarize(selected, span, today)
  // Older records may start halfway through the preceding window. Do not extrapolate that fragment.
  const comparable = !slice && period < 365 && days.some(d => d.day <= start - period)
  const previous = comparable ? summarize(days, period, start - 1).seconds : 0
  const delta = previous >= 1 && totals.seconds >= 1 ? Math.round((totals.seconds / previous - 1) * 100) : null
  const lookup = new Map(selected.map((d) => [d.day, d]))
  const hours = Array<number>(24).fill(0)
  let streak = 0, longest = 0, timedDays = 0
  let peak = { day: start, seconds: 0 }
  const buckets: { label: string; from: number; to: number; seconds: number; plays: number }[] = []
  for (let day = start; day <= today; day++) {
    const entry = lookup.get(day)
    const date = new Date(day * dayMs)
    const { seconds, plays } = entry ? summarize([entry], 1, day) : { seconds: 0, plays: 0 }
    if (seconds > 0) timedDays++
    streak = seconds > 0 ? streak + 1 : 0
    longest = Math.max(longest, streak)
    if (seconds >= peak.seconds) peak = { day, seconds }
    // Historical records can contain totals without an hourly breakdown or just part of one.
    // Reject impossible days; keep a partial breakdown explicitly separate from the period total.
    const clock = entry?.hours
    if (clock?.length === 24 && clock.every(v => Number.isFinite(v) && v >= 0) &&
        clock.reduce((n, v) => n + v, 0) <= seconds + 1e-5) {
      clock.forEach((value, i) => { hours[i] += value })
    }
    // A rolling year can touch 13 calendar months. Label partial months by their actual dates.
    if (period === 365 && !slice && buckets.length && date.getUTCDate() !== 1) {
      const bucket = buckets[buckets.length - 1]
      bucket.to = day
      bucket.seconds += seconds
      bucket.plays += plays
    } else {
      const label = period === 7 ? week.format(date) : period === 365 && !slice
        ? month.format(date).replace(/\.$/, '') : String(date.getUTCDate())
      buckets.push({ label, from: day, to: day, seconds, plays })
    }
  }
  const timedSeconds = hours.reduce((sum, n) => sum + n, 0)
  const partialClock = totals.seconds - timedSeconds > 1e-5
  const parts = [0, 6, 12, 18].map(i => hours.slice(i, i + 6).reduce((sum, n) => sum + n, 0))
  const bestHour = hours.indexOf(Math.max(...hours))
  return {
    ...totals, ...rankSongs(selected), period, delta, longest, peak, buckets,
    hours, timedSeconds, partialClock, parts, currentStreak: streak,
    averageDay: timedDays ? totals.seconds / timedDays : null,
    from: start, to: today, span, focus: slice?.kind ?? null,
    range: dateRange({ from: start, to: today }),
    bestHour: hours[bestHour] ? bestHour : null,
  }
}

export function reportTitle(report: Report) {
  if (report.span === 1) return 'Мой день'
  if (report.focus === 'month' && wholeMonth(report)) return 'Мой месяц'
  return report.focus ? 'Мои дни' : periodTitle(report.period)
}

export function shareText(report: Report, includeMusic: boolean) {
  const lines = [
    reportTitle(report) + ' в Alcyrel',
    report.range,
  ]
  if (report.seconds > 0) lines.push('Время с музыкой — ' + duration(report.seconds))
  lines.push('Прослушиваний — ' + report.plays)
  if (report.span > 1) lines.push('Дней с музыкой — ' + report.activeDays)
  if (includeMusic && report.artists[0]) lines.push('Исполнитель № 1 — ' + report.artists[0].artist)
  if (includeMusic && report.songs[0]) lines.push('Трек № 1 — ' + [report.songs[0].artist, report.songs[0].title].filter(Boolean).join(' — '))
  return lines.join('\n')
}
