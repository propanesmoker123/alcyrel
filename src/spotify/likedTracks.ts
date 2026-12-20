/** Cursors count raw entries, even if a local or deleted track has no
 * playable metadata. Bound pagination to the initial snapshot. */
interface Page {
  total: number
  nextOffset?: number
}

export function nextLikesOffset(last: Page, pages: Page[], offset: number) {
  const next = last.nextOffset
  return next !== undefined && Number.isSafeInteger(next) && next > offset && next < pages[0].total
    ? next : undefined
}

interface Song {
  key: string
  duration: number
  spotifyDurationMs?: number
}

/** Sum the unfiltered, de-duplicated set. Rounding each track to seconds
 * can skew large libraries by minutes. Older snapshots have seconds only. */
export function likedSummary<T extends Song>(pages: (Page & { items: T[] })[]) {
  const seen = new Set<string>()
  const tracks: T[] = []
  let elapsedMs = 0
  let missing = false
  for (const page of pages) {
    for (const song of page.items) {
      if (seen.has(song.key)) continue
      seen.add(song.key)
      tracks.push(song)
      const ms = song.spotifyDurationMs ?? song.duration * 1000
      if (ms > 0 && Number.isFinite(ms)) elapsedMs += ms
      else missing = true
    }
  }
  const total = pages[0]?.total ?? tracks.length
  return { tracks, total, seconds: elapsedMs / 1000, partial: missing || tracks.length < total }
}
