import { create } from 'zustand'
import { debouncedSaver, loadJSON } from '../lib/persist'
import type { ServiceId, Track } from '../vk/models'

type Totals = { seconds: number; plays: number }
type Breakdown = Partial<Record<ServiceId, Totals>>
export type SongCount = { title: string; artist: string; plays: number }
export type ListeningDay = {
  day: number
  services: Breakdown
  // Older versions only recorded service totals. Never infer songs from undated history.
  songs?: SongCount[]
  hours?: number[]
}
const services: ServiceId[] = ['vk', 'sc', 'spotify', 'youtube']
const storage = 'listening-days'
const saver = debouncedSaver(storage, 15_000)
let lastFlush = 0
const BATCH_INTERVAL_MS = 4000
let lastCommitAt = 0
let hasUncommittedDelta = false

// Map the local calendar date to a day number, including days with a clock change.
export function localDay(date = new Date()) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000
}

export const useListening = create<{ days: ListeningDay[] }>(() => ({ days: [] }))

export function summarize(days: ListeningDay[], period: number, today = localDay()) {
  const byService: Breakdown = {}
  let seconds = 0, plays = 0, activeDays = 0
  for (const entry of days) {
    if (entry.day <= today - period || entry.day > today) continue
    let heard = false
    for (const id of services) {
      const t = entry.services[id]
      if (!t) continue
      if (t.seconds > 0 || t.plays > 0) heard = true
      const total = byService[id] ??= { seconds: 0, plays: 0 }
      total.seconds += t.seconds
      total.plays += t.plays
      seconds += t.seconds
      plays += t.plays
    }
    if (heard) activeDays++
  }
  return { seconds, plays, activeDays, byService }
}

export async function initStats() {
  const saved = await loadJSON<ListeningDay[]>(storage)
  if (!Array.isArray(saved)) return
  const today = localDay()
  const days = saved.filter((d) => d && Number.isInteger(d.day) && d.day <= today && d.day > today - 365 &&
    d.services && typeof d.services === 'object' && !Array.isArray(d.services) && services.every((id) => {
      const t = d.services[id]
      return t === undefined || (t && Number.isFinite(t.seconds) && t.seconds >= 0 && Number.isInteger(t.plays) && t.plays >= 0)
    }))
  for (const d of days) {
    if (d.hours !== undefined && (!Array.isArray(d.hours) || d.hours.length !== 24 ||
      !d.hours.every((n) => Number.isFinite(n) && n >= 0))) delete d.hours
    if (d.songs !== undefined && (!Array.isArray(d.songs) || !d.songs.every((t) =>
      t && typeof t.title === 'string' && typeof t.artist === 'string' && Number.isSafeInteger(t.plays) && t.plays > 0))) delete d.songs
  }
  useListening.setState({ days })
  if (days.length !== saved.length) saver.save(days)
}

/** Use the same edition label in stored statistics and recent history lookups. */
export function listeningTrackTitle(track: Pick<Track, 'title' | 'subtitle'>) {
  return track.subtitle ? track.title + ' (' + track.subtitle + ')' : track.title
}

export function recordListening(id: ServiceId, elapsed: number, counted: boolean, day = localDay(),
  track?: Pick<Track, 'title' | 'artist' | 'subtitle'>, hour = new Date().getHours()) {
  if (elapsed <= 0 && !counted) return
  const { days } = useListening.getState()
  const index = days.findIndex((d) => d.day === day)
  const current = days[index]?.services
  const previous = current?.[id]
  const totals = { seconds: (previous?.seconds ?? 0) + elapsed, plays: (previous?.plays ?? 0) + Number(counted) }
  const hours: number[] = days[index]?.hours?.slice() ?? Array(24).fill(0)
  hours[hour] += elapsed
  const updated: ListeningDay = { ...days[index], day, hours, services: { ...current, [id]: totals } }
  if (counted && track?.title) {
    const title = listeningTrackTitle(track)
    const artist = track.artist || ''
    const songs = updated.songs?.slice() ?? []
    const i = songs.findIndex((s) => s.title === title && s.artist === artist)
    if (i < 0) songs.push({ title, artist, plays: 1 })
    else songs[i] = { ...songs[i], plays: songs[i].plays + 1 }
    updated.songs = songs
  }
  const next = index < 0 ? [updated, ...days.filter((d) => d.day > day - 365)] : days.slice()
  if (index >= 0) next[index] = updated
  useListening.setState({ days: next })
  hasUncommittedDelta = false
  lastCommitAt = Date.now()
  saver.save(next)
  if (lastCommitAt - lastFlush >= 15_000) {
    lastFlush = lastCommitAt
    saver.flush()
  }
}

/**
 * High-frequency playback tick entry point (4-5x/sec): updates today's in-place seconds/hours
 * with zero allocations and commits Zustand state + persistence at most every ~4s (or
 * immediately on counted plays, new day/service, or explicit `flushBufferedListening()`).
 */
export function bufferListening(
  id: ServiceId,
  elapsed: number,
  counted: boolean,
  track?: Pick<Track, 'title' | 'artist' | 'subtitle'>,
) {
  if (elapsed <= 0 && !counted) return
  const now = new Date()
  const day = localDay(now)
  const hour = now.getHours()
  const { days } = useListening.getState()
  const existing = days[0]?.day === day ? days[0] : days.find((d) => d.day === day)
  const serviceTotals = existing?.services[id]
  if (!counted && existing && serviceTotals && existing.hours) {
    serviceTotals.seconds += elapsed
    existing.hours[hour] += elapsed
    hasUncommittedDelta = true
    const nowMs = now.getTime()
    if (nowMs - lastCommitAt >= BATCH_INTERVAL_MS) {
      flushBufferedListening()
    }
    return
  }
  recordListening(id, elapsed, counted, day, track, hour)
}

export function flushBufferedListening() {
  if (!hasUncommittedDelta) return
  hasUncommittedDelta = false
  const nowMs = Date.now()
  lastCommitAt = nowMs
  const next = useListening.getState().days.slice()
  useListening.setState({ days: next })
  saver.save(next)
  if (nowMs - lastFlush >= 15_000) {
    lastFlush = nowMs
    saver.flush()
  }
}

export function clearStats() {
  hasUncommittedDelta = false
  lastCommitAt = 0
  useListening.setState({ days: [] })
  saver.save([])
  saver.flush()
}
