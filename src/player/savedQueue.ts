import type { Cover, Track } from '../vk/models'
import { createQueue, type QueueState, type RepeatMode } from './queue'

/** A track may appear more than once, even with different playlist item IDs. */
export interface SavedTracks {
  tracks: (Track & { artworkIndex?: number })[]
  artwork?: Cover[]
}

// Keep one copy of each cover. A browser demo cover alone can take several KB.
const packed = new WeakMap<Track[], SavedTracks>()

export function packTracks(items: Track[]): SavedTracks {
  const cached = packed.get(items)
  if (cached) return cached
  const artwork: Cover[] = []
  const indexes = new Map<string, number>()
  const tracks = items.map((item) => {
    const { cover, ...track } = item
    // Object URLs and local session stream tokens only work for the lifetime of the current app run.
    if (
      track.url?.startsWith('blob:') ||
      track.url?.includes('/local/stream/')
    ) {
      delete track.url
      track.urlFetchedAt = 0
    }
    if (!cover) return track
    const cleanCover =
      cover.s.includes('/local/cover/') || cover.m.includes('/local/cover/') || cover.l.includes('/local/cover/')
        ? undefined
        : cover
    if (!cleanCover) return track
    const key = JSON.stringify([cleanCover.s, cleanCover.m, cleanCover.l])
    let index = indexes.get(key)
    if (index === undefined) {
      index = artwork.push(cleanCover) - 1
      indexes.set(key, index)
    }
    return { ...track, artworkIndex: index }
  })
  const result = { tracks, artwork }
  packed.set(items, result)
  return result
}

export const isValidSavedTrack = (t: unknown): t is Track =>
  Boolean(t && typeof t === 'object' && typeof (t as Track).key === 'string' && typeof (t as Track).id === 'number')

export function unpackTracks(data: SavedTracks): Track[] {
  if (!Array.isArray(data.tracks)) return []
  return data.tracks.filter((track): boolean => isValidSavedTrack(track)).map(({ artworkIndex, ...t }) => {
    const cover = artworkIndex === undefined ? t.cover : data.artwork?.[artworkIndex]
    return cover ? { ...t, cover } : t
  })
}

export function restoreQueue(saved: SavedTracks & {
  pos: number
  order?: number[]
  repeat: RepeatMode
  shuffle: boolean
}): QueueState<Track> | null {
  const items = unpackTracks(saved)
  if (!items.length) return null
  const repeat = saved.repeat === 'one' || saved.repeat === 'all' ? saved.repeat : 'off'
  const pos = Number.isFinite(saved.pos) ? Math.trunc(saved.pos) : 0
  const q = createQueue(items, pos, false, repeat)
  // v1 stored tracks in play order with no separate permutation.
  const order = saved.order
  if (Array.isArray(order) && order.length === items.length &&
      order.every((i) => Number.isInteger(i) && i >= 0 && i < items.length) &&
      new Set(order).size === items.length) {
    q.order = order
  }
  q.shuffle = saved.shuffle === true
  return q
}
