import { create } from 'zustand'
import type { LyricsLine, Track } from '../vk/models'
import type { TimedWord } from './timing'

const STORE = 'nocturne:lyrics:offsets:v1'
const MAX_TRACKS = 160
export const MAX_SHIFT = 10_000
export const SHIFT_STEP = 100

export function shiftKeyFor(track: Pick<Track, 'key' | 'service'> | null | undefined): string | null {
  if (!track?.key) return null
  return (track.service === 'youtube' ? 'cc:' : 'song:') + track.key
}

interface LyricShiftStore {
  version: number
  overrides: Record<string, number>
  /** Track key whose currently rendered lyrics have time-sync cues (null when plain/unsynced). */
  syncedTrackKey: string | null
  setSyncedTrackKey(key: string | null): void
  nudge(id: string, deltaMs: number): number
  reset(id: string): void
}

export const useLyricShiftStore = create<LyricShiftStore>((set) => ({
  version: 0,
  overrides: {},
  syncedTrackKey: null,
  setSyncedTrackKey(syncedTrackKey) {
    set((st) => (st.syncedTrackKey === syncedTrackKey ? st : { syncedTrackKey }))
  },
  nudge(id, deltaMs) {
    const next = clampShift(readShift(id) + deltaMs)
    saveShift(id, next)
    set((st) => ({ version: st.version + 1, overrides: { ...st.overrides, [id]: next } }))
    return next
  },
  reset(id) {
    saveShift(id, 0)
    set((st) => ({ version: st.version + 1, overrides: { ...st.overrides, [id]: 0 } }))
  },
}))

export function useTrackLyricShift(id: string | null): number {
  return useLyricShiftStore((st) => (id ? (st.overrides[id] ?? readShift(id)) : 0))
}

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

/**
 * Guards against tiny <=950 ms backward audio-clock jitter during normal playback,
 * while immediately applying manual sync-shift adjustments (even while paused).
 */
export function resolveLyricSampleMs(
  rawMs: number,
  prevMs: number,
  shiftChanged: boolean,
): { nowMs: number; nextPrevMs: number } {
  const clamped = Math.max(0, rawMs)
  if (shiftChanged) return { nowMs: clamped, nextPrevMs: clamped }
  const wrappedTrack = prevMs > 10_000 && clamped < 2_000
  if (!wrappedTrack && prevMs >= 0 && clamped < prevMs && prevMs - clamped <= 950) {
    return { nowMs: prevMs, nextPrevMs: prevMs }
  }
  return { nowMs: clamped, nextPrevMs: clamped }
}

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
