import type { Lyrics, LyricsLine, LyricsWord } from '../vk/models'

const digest = (text: string) => text.toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]/gu, '')
const valid = (value: number | undefined): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0

function usableWords(line: LyricsLine, next: number | undefined, limit: number): LyricsWord[] | undefined {
  const words = line.words
  if (!Array.isArray(words) || !words.length) return
  let last = -1
  let close = 0
  for (const w of words) {
    if (!w || typeof w.text !== 'string' || !w.text.trim() || !valid(w.begin) ||
      w.begin < (line.begin ?? 0) || w.begin <= last || w.begin >= limit ||
      (next !== undefined && w.begin >= next) ||
      (w.end !== undefined && (!valid(w.end) || w.end <= w.begin || w.end > limit))) return
    if (last >= 0 && w.begin - last < 30) close++
    last = w.begin
  }
  if (words.length >= 3 && close * 2 >= words.length - 1) return
  // Do not replace a complete line with partial or unrelated word data.
  if (digest(words.map(w => w.text).join('')) !== digest(line.text)) return
  return words
}

/** Retain readable text even when a provider's timestamps cannot be trusted.
 * Never synthesize word times, re-order verses or rescale a different recording. */
export function checkedLyrics(value: Lyrics | null | undefined, seconds = 0): Lyrics | null {
  if (!value || !Array.isArray(value.lines)) return null
  const lines = value.lines.filter(l => typeof l?.text === 'string' && l.text.trim())
  if (!lines.some(l => /[\p{L}\p{N}]/u.test(l.text))) {
    return value.instrumental ? { ...value, synced: false, lines: [] } : null
  }
  const slackMs = Math.min(5000, Math.max(2000, Math.round(seconds * 30)))
  const limit = seconds > 0 ? seconds * 1000 + slackMs : Infinity
  if (!value.synced || !lines.every((line, i) => valid(line.begin) && line.begin < limit &&
    (i === 0 || line.begin > lines[i - 1].begin!))) {
    return { ...value, synced: false, lines: lines.map(({ text }) => ({ text })) }
  }

  let changed = lines.length !== value.lines.length
  const normalized = lines.map((line, i) => {
    const next = lines[i + 1]?.begin
    const words = usableWords(line, next, limit)
    const end = valid(line.end) && line.end > line.begin! && line.end <= limit ? line.end : undefined
    if (words === line.words && end === line.end) return line
    changed = true
    return { text: line.text, begin: line.begin, ...(end !== undefined && { end }), ...(words && { words }) }
  })
  return changed ? { ...value, lines: normalized } : value
}

/** A word-timed version is only an upgrade over native line sync if the verses agree. */
export function sameVerses(a: Lyrics, b: Lyrics): boolean {
  const keys = (l: Lyrics) => l.lines.map(line => digest(line.text)).filter(Boolean)
  const left = keys(a)
  const right = keys(b)
  if (!left.length || !right.length) return false
  if (left.join('') === right.join('')) return true // Same words, different line breaks.
  // Count individual occurrences in order. One shared hook repeated many times
  // must not let an unrelated lyric replace an authoritative line-timed version.
  const positions = new Map<string, number[]>()
  for (let i = left.length - 1; i >= 0; i--) {
    const key = left[i]
    const occurrences = positions.get(key) ?? []
    occurrences.push(i)
    positions.set(key, occurrences)
  }
  let last = -1
  let matches = 0
  for (const key of right) {
    const occurrences = positions.get(key)
    if (!occurrences) continue
    while (occurrences.length && occurrences[occurrences.length - 1] <= last) occurrences.pop()
    if (occurrences.length) {
      last = occurrences.pop()!
      matches++
    }
  }
  return matches >= Math.max(left.length, right.length) * 2 / 3
}
