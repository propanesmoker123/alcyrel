import { foldForFind, type FindPlan } from '../lib/panelFind'

export interface RankedEntry {
  artist: string
  title?: string
  plays: number
}

export const rankingPageSize = 8

/** The captured number is the original rank. Filtering never renumbers the
 * songs and punctuation-only input is not a wildcard. */
export function rankingFindPlan(
  rows: readonly RankedEntry[], query: string, cache = new WeakMap<RankedEntry, string>(),
): FindPlan | null {
  const clean = query.trim()
  if (!clean) return null
  const byPlace = /^[#№]\s*(\d+)$/.exec(clean)
  if (byPlace) {
    const index = Number(byPlace[1]) - 1
    const ok = Number.isSafeInteger(index) && index >= 0 && index < rows.length
    return { start: ok ? index : 0, end: ok ? index + 1 : 0, accepts: () => true }
  }
  const folded = foldForFind(clean)
  const words = folded.split(' ')
  return {
    start: 0,
    end: folded ? rows.length : 0,
    accepts(index: number) {
      const row = rows[index]
      let text = cache.get(row)
      if (text === undefined) {
        text = foldForFind(row.artist + ' ' + (row.title ?? ''))
        cache.set(row, text)
      }
      return words.every(w => text.includes(w))
    },
  }
}

export function rankingPage(count: number, requested: number, size = rankingPageSize) {
  const pages = Math.ceil(count / size)
  const page = Math.max(0, Math.min(requested, pages - 1))
  const start = page * size
  const end = Math.min(count, start + size)
  return { page, start, end, pages }
}

export function rankingTarget(key: string, index: number, count: number) {
  if (!count) return null
  switch (key) {
    case 'Home': return 0
    case 'End': return count - 1
    case 'ArrowUp': return Math.max(0, index - 1)
    case 'ArrowDown': return Math.min(count - 1, index + 1)
    case 'PageUp': return Math.max(0, index - rankingPageSize)
    case 'PageDown': return Math.min(count - 1, index + rankingPageSize)
    default: return null
  }
}

/** No artist portraits are fetched; use a deterministic local mark. */
export function initials(artist: string) {
  const words = artist.match(/[\p{L}\p{N}]+/gu) ?? []
  const a = Array.from(words[0] ?? '')
  const b = Array.from(words[1] ?? '')
  return Array.from(((a[0] ?? '') + (b[0] ?? a[1] ?? '')).toLocaleUpperCase('ru')).slice(0, 2).join('')
}
