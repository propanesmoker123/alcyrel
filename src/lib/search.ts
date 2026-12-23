import type { Track } from '../vk/models'
import { filterTracks, normalizeSearch } from './format'

const normSub = (t: Pick<Track, 'subtitle'>) => normalizeSearch(t.subtitle ?? '')

/** Same recording even when VK serves it from different owners (library copy vs catalog). */
export const sameSong = (a: Track, b: Track) => {
  if (a.releaseId && b.releaseId) return a.releaseId === b.releaseId
  return (
    normalizeSearch(a.title) === normalizeSearch(b.title) &&
    normalizeSearch(a.artist) === normalizeSearch(b.artist) &&
    normSub(a) === normSub(b) &&
    Math.abs(a.duration - b.duration) <= 2
  )
}

/** Library tracks matching the query, and the VK results minus the songs already found there. */
export function splitOwnFirst(library: Track[], global: Track[], q: string): { own: Track[]; others: Track[] } {
  const own = q.trim() ? filterTracks(library, q) : []
  if (own.length === 0) return { own, others: global }
  const ownReleaseIds = new Set<string>()
  const ownByKey = new Map<string, { duration: number; releaseId?: string }[]>()
  for (const o of own) {
    if (o.releaseId) ownReleaseIds.add(o.releaseId)
    const k = `${normalizeSearch(o.title)}\0${normalizeSearch(o.artist)}\0${normSub(o)}`
    const entries = ownByKey.get(k)
    const entry = { duration: o.duration, releaseId: o.releaseId }
    if (entries) entries.push(entry)
    else ownByKey.set(k, [entry])
  }
  return {
    own,
    others: global.filter((g) => {
      if (g.releaseId && ownReleaseIds.has(g.releaseId)) return false
      const entries = ownByKey.get(`${normalizeSearch(g.title)}\0${normalizeSearch(g.artist)}\0${normSub(g)}`)
      return !(entries && entries.some((e) => !(g.releaseId && e.releaseId) && Math.abs(e.duration - g.duration) <= 2))
    }),
  }
}

/** Preserve each provider's ranking and keep different versions on different services. */
export function mergeSearchResults(groups: Track[][]) {
  const result: Track[] = []
  const seen = new Set<string>()
  const max = Math.max(0, ...groups.map((g) => g.length))
  for (let i = 0; i < max; i++) {
    for (const group of groups) {
      const t = group[i]
      if (!t) continue
      const key = (t.service ?? 'vk') + '/' + t.key
      if (seen.has(key)) continue
      seen.add(key)
      result.push(t)
    }
  }
  return result
}
