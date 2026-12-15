import type { LyricsLine } from '../vk/models'
import type { TimedWord } from './timing'

const STORE = 'nocturne:lyrics:offsets:v1'
const MAX_TRACKS = 160
export const MAX_SHIFT = 10_000
export const SHIFT_STEP = 100

export function clampShift(value: number) {
  if (!Number.isFinite(value)) return 0
  return Math.max(-MAX_SHIFT, Math.min(MAX_SHIFT, Math.round(value / SHIFT_STEP) * SHIFT_STEP))
}

export function formatShift(ms: number) {
  return (ms > 0 ? '+' : ms < 0 ? '−' : '') + (Math.abs(ms) / 1000).toFixed(1).replace('.', ',') + ' с'
}

function readRows(): [string, number][] {
  try {
    const rows = JSON.parse(localStorage.getItem(STORE) ?? '[]')
    return Array.isArray(rows) ? rows.filter(row => Array.isArray(row) && typeof row[0] === 'string' &&
      Number.isFinite(row[1])).slice(-MAX_TRACKS) : []
  } catch {
    return []
  }
}

export function readShift(id: string) {
  return clampShift(readRows().find(([key]) => key === id)?.[1] ?? 0)
}

export function saveShift(id: string, value: number) {
  const ms = clampShift(value)
  const entries = readRows().filter(([key]) => key !== id)
  if (ms !== 0) entries.push([id, ms])
  try {
    localStorage.setItem(STORE, JSON.stringify(entries.slice(-MAX_TRACKS)))
    return true
  } catch {
    return false
  }
}

// Positive means "show the words later". The audio clock and the waveform are not shifted.
export const lyricClock = (audioMs: number, shift: number) => audioMs - shift
export const audioClock = (lyricMs: number, shift: number) => Math.max(0, lyricMs + shift)

/** Never promote a line-only timestamp to an invented word schedule. A missing
 * end can use the next cue; without a boundary keep the whole line together. */
export function providerCues(lines: LyricsLine[]): TimedWord[][] {
  return lines.map((line, i) => {
    if (!line.words?.length) return []
    const result: TimedWord[] = []
    for (const [j, word] of line.words.entries()) {
      const end = word.end ?? line.words[j + 1]?.begin ?? line.end ?? lines[i + 1]?.begin
      if (end === undefined || end <= word.begin) return []
      result.push({ text: word.text, begin: word.begin, end })
    }
    return result
  })
}
