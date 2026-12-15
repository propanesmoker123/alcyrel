import { foldForFind, type FindPlan } from '../lib/panelFind'
import type { LyricsLine } from '../vk/models'

interface LyricMatches extends FindPlan {
  last: (index: number) => number
}

/** Search the words in the order sung. A phrase may wrap, but cannot start
 * on a previous line, cross a stanza break or invent an audio cue. */
export function lineFindPlan(
  lines: readonly LyricsLine[], query: string, cache = new WeakMap<LyricsLine, string>(),
): LyricMatches | null {
  if (!query.trim()) return null
  const phrase = foldForFind(query)
  const firstWord = phrase.split(' ', 1)[0]
  const text = (line: LyricsLine) => {
    let folded = cache.get(line)
    if (folded === undefined) {
      folded = foldForFind(line.text)
      if (!/[\p{L}\p{N}]/u.test(folded)) folded = ''
      cache.set(line, folded)
    }
    return folded
  }
  const last = (index: number) => {
    let block = text(lines[index])
    if (!block || !block.includes(firstWord)) return -1
    if (block.includes(phrase)) return index
    if (!phrase.includes(' ')) return -1
    const limit = block.length
    for (let i = index + 1; i < Math.min(index + 3, lines.length); i++) {
      const row = text(lines[i])
      const end = lines[i - 1].end, start = lines[i].begin
      if (!row || (start !== undefined && end !== undefined && start - end > 4000)) break
      block += ' ' + row
      const found = block.indexOf(phrase)
      if (found >= 0) return found < limit ? i : -1
    }
    return -1
  }
  return { start: 0, end: phrase ? lines.length : 0, accepts: i => last(i) >= 0, last }
}

/** Move by rendered distance instead of assuming one fixed height per line.
 * A row with no seek target has no entry in the button map. */
export function lineKeyTarget(
  key: string, index: number, count: number, height: number, top: (index: number) => number | null,
) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageUp', 'PageDown'].includes(key)) return null
  const direction = key === 'Home' || key === 'ArrowDown' || key === 'PageDown' ? 1 : -1
  const first = key === 'Home' ? 0 : key === 'End' ? count - 1 : index + direction
  const page = key === 'PageUp' || key === 'PageDown'
  const start = top(index) ?? 0
  let best = index
  for (let i = first; i >= 0 && i < count; i += direction) {
    const y = top(i)
    if (y === null) continue
    if (!page) return i
    if (best !== index && Math.abs(y - start) > height * .8) break
    best = i
  }
  return best
}
