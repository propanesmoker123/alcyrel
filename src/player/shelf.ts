import { formatLongDuration, pluralRu } from '../lib/format'
import { foldForFind } from '../lib/panelFind'
import type { Track } from '../vk/models'
import type { LocalPlaylist } from './localPlaylists'

export const trackOrders = {
  source: 'По порядку', title: 'По названию', artist: 'По исполнителю', short: 'Сначала короткие', long: 'Сначала длинные',
}
export const playlistOrders = {
  source: 'По порядку', title: 'По названию', count: 'Больше треков', oldest: 'Сначала ранние',
}
export type TrackOrder = keyof typeof trackOrders
export type PlaylistOrder = keyof typeof playlistOrders
export type ShelfRow = Track | LocalPlaylist
export interface ShelfHit { index: number; song?: Track }

const collator = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' })
const calendar = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'short', year: 'numeric' })
const safe = (value: string | undefined) => typeof value === 'string' ? value.trim() : ''

export const trackCount = (n: number) => n.toLocaleString('ru') + ' ' + pluralRu(n, 'трек', 'трека', 'треков')
export const playlistCount = (n: number) => n.toLocaleString('ru') + ' ' + pluralRu(n, 'плейлист', 'плейлиста', 'плейлистов')

export function playlistDate(time: number) {
  return Number.isFinite(time) && time > 0 && !Number.isNaN(new Date(time).getTime())
    ? calendar.format(time).replace(/\sг\.$/u, '') : ''
}

export function songCaption(t: Track) {
  const title = safe(t.title)
  const subtitle = safe(t.subtitle)
  return [safe(t.artist), title + (subtitle ? ' (' + subtitle + ')' : '')].filter(Boolean).join(' — ')
}

function timed(t: Pick<Track, 'duration' | 'isLive'>) {
  return !t.isLive && Number.isFinite(t.duration) && t.duration > 0
}

/** This describes the lengths of the recordings, not time actually listened.
 * A live source or missing duration should never silently become zero. */
export function runningTime(items: readonly Pick<Track, 'duration' | 'isLive'>[]) {
  if (!items.length) return ''
  let seconds = 0
  for (const item of items) {
    if (!timed(item)) return ''
    seconds += item.duration
  }
  return !Number.isFinite(seconds) ? '' : seconds < 1 ? '< 1 с'
    : seconds < 60 ? Math.floor(seconds) + ' с' : formatLongDuration(seconds)
}

export function orderTracks(items: Track[], order: TrackOrder) {
  if (order === 'source') return items
  if (order === 'short' || order === 'long') {
    const sign = order === 'short' ? 1 : -1
    return items.slice().sort((a, b) => {
      if (!timed(a)) return timed(b) ? 1 : 0
      return timed(b) ? (a.duration - b.duration) * sign : -1
    })
  }
  return items.slice().sort((a, b) => {
    const x = safe(a[order]), y = safe(b[order])
    return (!x || !y) ? Number(!x) - Number(!y) : collator.compare(x, y)
  })
}

export function orderPlaylists(lists: LocalPlaylist[], order: PlaylistOrder) {
  if (order === 'source') return lists
  if (order === 'count') return lists.slice().sort((a, b) => b.tracks.length - a.tracks.length)
  if (order === 'oldest') return lists.slice().sort((a, b) => {
    const valid = (t: number) => Number.isFinite(t) && t > 0 && t <= 8.64e15
    return valid(a.createdAt) && valid(b.createdAt) ? a.createdAt - b.createdAt :
      Number(valid(b.createdAt)) - Number(valid(a.createdAt))
  })
  return lists.slice().sort((a, b) => collator.compare(a.title, b.title))
}

/** A phrase must match one track or the playlist's own title, not a combination
 * of unrelated songs. Yield even inside a single long playlist. */
export function runShelfSearch(
  rows: readonly ShelfRow[], query: string, done: (results: ShelfHit[]) => void,
  cache = new WeakMap<ShelfRow, string>(), clock = () => performance.now(),
) {
  const words = foldForFind(query).split(' ').filter(Boolean)
  const hits: ShelfHit[] = []
  const matches = (entry: ShelfRow) => {
    let haystack = cache.get(entry)
    if (haystack === undefined) {
      haystack = foldForFind('tracks' in entry ? entry.title : songCaption(entry))
      cache.set(entry, haystack)
    }
    return words.every(w => haystack.includes(w))
  }
  let index = 0, child = -1
  let timer: ReturnType<typeof setTimeout> | undefined
  function visit() {
    const until = clock() + 3
    let steps = 0
    while (index < rows.length) {
      if (++steps % 64 === 0 && clock() >= until) {
        timer = setTimeout(visit, 0)
        return
      }
      const row = rows[index]
      if (child === -1) {
        if (matches(row)) hits.push({ index })
        else if ('tracks' in row && row.tracks.length) { child = 0; continue }
      } else if ('tracks' in row) {
        const song = row.tracks[child]
        if (matches(song)) hits.push({ index, song })
        else if (++child < row.tracks.length) continue
      }
      child = -1
      index++
    }
    done(hits)
  }
  if (words.length) visit()
  else done(hits)
  return () => { if (timer !== undefined) clearTimeout(timer) }
}
