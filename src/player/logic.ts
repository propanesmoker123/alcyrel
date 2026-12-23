import { serviceOf, type Track } from '../vk/models'
import { current, type QueueState } from './queue'

/** VK signs stream URLs for a limited time; refresh well before they expire. */
export const URL_MAX_AGE_MS = 2 * 3600_000

/** SoundCloud's stream links live minutes and may be single-use: one is taken right before playing. */
export const SC_URL_MAX_AGE_MS = 60_000

export function needsFreshUrl(t: Track, now: number, maxAge = URL_MAX_AGE_MS): boolean {
  if (!t.url) return true
  if (serviceOf(t) === 'spotify' || t.url.startsWith('spotify:')) return false
  if (t.url.startsWith('blob:') || t.url.startsWith('data:')) return false
  return now - t.urlFetchedAt > (serviceOf(t) === 'sc' ? SC_URL_MAX_AGE_MS : maxAge)
}

/** iOS behaviour: "previous" restarts the track unless it just began. */
export function prevAction(position: number): 'restart' | 'previous' {
  return position > 3 ? 'restart' : 'previous'
}

/** Slider position → element volume on a perceptual (square) curve. */
export function volumeToGain(v: number): number {
  const c = Math.min(1, Math.max(0, v))
  return c * c
}

/** Tracks from `incoming` whose key is not already in `existing` (and not repeated). */
export function dedupeAppend(existing: Track[], incoming: Track[]): Track[] {
  const seen = new Set(existing.map((t) => t.key))
  const out: Track[] = []
  for (const t of incoming) {
    if (seen.has(t.key)) continue
    seen.add(t.key)
    out.push(t)
  }
  return out
}

/** Time left in the current track plus everything queued after it. */
export function remainingSeconds(q: QueueState<Track> | null, position: number): number {
  if (!q) return 0
  const cur = current(q)
  if (!cur) return 0
  let seconds = Math.max(0, (cur.duration || 0) - position)
  for (let pos = q.pos + 1; pos < q.order.length; pos++) {
    const track = q.items[q.order[pos]]
    if (track.playable && track.duration > 0) seconds += track.duration
  }
  return seconds
}

/** Seconds really heard between two time updates: ordinary playback steps only, never a seek. */
export function heardBetween(prev: number, now: number, rate = 1): number {
  const d = now - prev
  const speed = Number.isFinite(rate) && rate > 0 ? rate : 1
  const limit = 2 * Math.max(1, speed)
  return d > 0 && d < limit ? d : 0
}

/** Real wall-clock seconds spent listening for a track-time delta at `rate`. */
export function realListeningSeconds(trackElapsed: number, rate = 1): number {
  if (!Number.isFinite(trackElapsed) || trackElapsed <= 0) return 0
  const speed = Number.isFinite(rate) && rate > 0 ? rate : 1
  return trackElapsed / speed
}

/** Share of a track that must be heard before it goes into «Недавние». */
export const HISTORY_SHARE = 0.5

export function heardEnough(heard: number, duration: number): boolean {
  return duration > 0 && heard >= duration * HISTORY_SHARE
}
