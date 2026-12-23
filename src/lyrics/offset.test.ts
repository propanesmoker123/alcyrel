import { afterEach, describe, expect, test, vi } from 'vitest'
import { findActiveLineIndex } from './timing'
import { audioClock, clampShift, formatShift, lyricClock, providerCues, readShift, resolveLyricSampleMs, saveShift, useLyricShiftStore } from './offset'

afterEach(() => vi.unstubAllGlobals())

describe('per-track timing correction', () => {
  test('positive shift delays text, line seek reverses it, without moving audio below zero', () => {
    for (const offset of [-10_000, -1300, 0, 600, 10_000]) {
      expect(lyricClock(audioClock(12_000, offset), offset)).toBe(12_000)
    }
    expect(lyricClock(250, 700)).toBe(-450)
    expect(audioClock(250, -700)).toBe(0)
    expect(formatShift(200)).toBe('+0,2 с')
    expect(formatShift(-1500)).toBe('−1,5 с')
    expect(clampShift(Number.NaN)).toBe(0)
    expect(clampShift(1540)).toBe(1500)
  })

  test('distinguishes captions from songs, evicts old keys, forgets reset, tolerates damaged storage', () => {
    let data = 'bad json'
    vi.stubGlobal('localStorage', { getItem: () => data, setItem: (_: string, s: string) => { data = s } })
    expect(readShift('song:a')).toBe(0)
    for (let i = 0; i < 160; i++) saveShift('song:' + i, 100)
    saveShift('song:a', -15000)
    saveShift('cc:a', 20000)
    expect(JSON.parse(data)).toHaveLength(160)
    expect(readShift('song:0')).toBe(0)
    expect(readShift('song:a')).toBe(-10_000)
    expect(readShift('cc:a')).toBe(10_000)
    saveShift('song:a', 0)
    expect(readShift('song:a')).toBe(0)
    expect(JSON.parse(data)).toHaveLength(159)
  })

  test('reports a failed save instead of falsely indicating persistence', () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => { throw new Error('quota') } })
    expect(saveShift('song:a', 300)).toBe(false)
  })

  test('uses only a real boundary and never invents words on line-only lyrics', () => {
    expect(providerCues([
      { text: 'a b', begin: 0 },
      { text: 'c d e', begin: 1000, words: [{ text: 'c d', begin: 1000 }, { text: 'e', begin: 1500 }] },
      { text: 'f', begin: 2000, words: [{ text: 'f', begin: 2000 }] },
    ])).toEqual([[], [{ text: 'c d', begin: 1000, end: 1500 }, { text: 'e', begin: 1500, end: 2000 }], []])
  })

  test('tracks whether the active track has synced lyrics so plain lyrics disable sync controls', () => {
    useLyricShiftStore.getState().setSyncedTrackKey(null)
    expect(useLyricShiftStore.getState().syncedTrackKey).toBeNull()
    useLyricShiftStore.getState().setSyncedTrackKey('1_42')
    expect(useLyricShiftStore.getState().syncedTrackKey).toBe('1_42')
    useLyricShiftStore.getState().setSyncedTrackKey(null)
    expect(useLyricShiftStore.getState().syncedTrackKey).toBeNull()
  })

  test('paused +0.2s sync shift bypasses backward-jitter clamp and switches highlight immediately', () => {
    const lines = [
      { text: 'Previous line', begin: 5_000 },
      { text: 'Current line', begin: 10_000 },
    ]
    // Paused at 10.1s with shift = 0 -> line 1 active
    const initial = resolveLyricSampleMs(lyricClock(10_100, 0), -1, false)
    expect(initial.nowMs).toBe(10_100)
    expect(findActiveLineIndex(lines, initial.nowMs)).toBe(1)

    // Ordinary 200ms backward audio jitter without shift change is still clamped to 10.1s
    const jitter = resolveLyricSampleMs(9_900, initial.nextPrevMs, false)
    expect(jitter.nowMs).toBe(10_100)
    expect(findActiveLineIndex(lines, jitter.nowMs)).toBe(1)

    // Manual +200ms shift moves lyric clock to 9.9s and immediately highlights line 0
    const shifted = resolveLyricSampleMs(lyricClock(10_100, 200), initial.nextPrevMs, true)
    expect(shifted.nowMs).toBe(9_900)
    expect(findActiveLineIndex(lines, shifted.nowMs)).toBe(0)
  })
})
