import { describe, expect, test, vi } from 'vitest'
import { DEFAULT_SETTINGS, KARAOKE_STYLES } from '../lib/settings'
import {
  MIN_MOTIF_DURATION_MS,
  MOTIF_ANTICIPATION_MS,
  activeKaraokeStyle,
  hasWordSparks,
  karaokeCues,
  motifProgressAt,
  motifWindow,
  needsMotifPaint,
  needsWordPaint,
  paintWord,
  previewProgress,
  resolveKaraokeLook,
  sparkForWord,
  visualWordProgress,
} from './karaoke'
import { wordProgressAt } from './timing'
import { leadWordAt } from './meaning'
import { BEAT_HZ } from './beats'
import { parseLrc, spotifyLines } from './parse'
import { checkedLyrics } from './quality'

describe('automatic karaoke timing', () => {
  const line = { text: 'Тише над водой', begin: 1000, end: 3200 }
  const timed = {
    text: 'Вечер плывёт', begin: 3200, end: 6100,
    words: [{ text: 'Вечер', begin: 3225, end: 4000 }, { text: 'плывёт', begin: 4510, end: 5820 }],
  }
  const lyrics = { synced: true, lines: [line, timed, { text: 'Дальше', begin: 6100 }] }

  test('fills line-only rows and the last row, preserving exact words and pauses on adjacent rows', () => {
    const [first, second, last] = karaokeCues(lyrics, true)
    expect(first!.map(word => word.text)).toEqual(line.text.split(' '))
    expect(first![0]!.begin).toBe(1000)
    expect(first!.at(-1)!.end).toBeLessThanOrEqual(3200)
    expect(second).toEqual(timed.words)
    expect(last![0]!.end).toBeGreaterThan(6100)
    expect(line).not.toHaveProperty('words')
    const word = first![1]!
    const now = (word.begin + word.end) / 2
    expect(first!.map(cue => wordProgressAt(cue, now))).toEqual([1, .5, 0])
    expect(first!.map(cue => wordProgressAt(cue, line.begin))).toEqual([0, 0, 0])
  })

  test('restores a word sweep on ordinary LRC and Spotify line timestamps, without spanning an instrumental break', () => {
    const lrc = { synced: true, lines: parseLrc('[00:01.00]Тише над водой\n[00:19.00]Дальше') }
    const spotify = spotifyLines({ syncType: 'LINE_SYNCED', lines: [
      { startTimeMs: '1000', words: line.text }, { startTimeMs: '19000', words: 'Дальше' },
    ] })
    for (const parsed of [lrc, spotify]) {
      const first = karaokeCues(checkedLyrics(parsed, 25)!, true)[0]!
      expect(first.map(w => w.text)).toEqual(line.text.split(' '))
      expect(first.at(-1)!.end).toBeLessThan(5000)
    }
  })

  test('keeps real phrase boundaries; ignores partial metadata rejected by the lyrics reader', () => {
    const rows = checkedLyrics({ synced: true, lines: [
      { ...line, words: [{ text: 'Тише над', begin: 1000 }, { text: 'водой', begin: 2300 }] },
      { ...timed, words: timed.words.slice(0, 1) },
    ] })!
    const [phrases, estimated] = karaokeCues(rows, true)
    expect(phrases).toEqual([{ text: 'Тише над', begin: 1000, end: 2300 }, { text: 'водой', begin: 2300, end: 3200 }])
    expect(estimated!.map(w => w.text)).toEqual(['Вечер', 'плывёт'])
    expect(rows.lines[1]!.words).toBeUndefined()
  })

  test('uses the vocal envelope for estimated timing without retiming provider words', () => {
    const vocal = new Float32Array(BEAT_HZ * 7)
    vocal.fill(.95, Math.round(1.18 * BEAT_HZ), 3 * BEAT_HZ)
    const [first, second] = karaokeCues(lyrics, true, vocal)
    expect(first![0]!.begin).toBeGreaterThan(line.begin)
    expect(second).toEqual(timed.words)
  })

  test('does not infer words when disabled, unsynced or missing a line start, or for musical rests', () => {
    expect(karaokeCues({ ...lyrics, synced: false }, true)).toEqual([])
    expect(karaokeCues(lyrics, false)[0]).toEqual([])
    expect(karaokeCues({ synced: true, lines: [
      { text: 'Без метки' }, { text: '♪', begin: 1200 }, { text: ' ', begin: 2200 },
    ] }, true)).toEqual([[], [], []])
  })

  test('short lines finish before the next row and an absent final word end does not drop the row', () => {
    const [first, last] = karaokeCues({ synced: true, lines: [
      { text: 'Раз два три четыре пять', begin: 1000 },
      { text: 'Конец', begin: 1200, words: [{ text: 'Конец', begin: 1300 }] },
    ] }, true)
    expect(first).toHaveLength(5)
    expect(first!.every(word => word.end > word.begin && word.end <= 1200)).toBe(true)
    expect(last![0]!.begin).toBe(1300)
    expect(last![0]!.end).toBeGreaterThan(1300)
  })
})

describe('random automatic karaoke look', () => {
  const manual = ['prism', 'bounce', 'orbit', 'spectrum', 'silk', 'neon', 'comet', 'liquid', 'bloom']

  test('selects only existing manual looks; every look is reachable', () => {
    const picked = manual.map((_, i) => resolveKaraokeLook(undefined, 'track-a', 'auto', () => (i + .5) / manual.length).style)
    expect(picked).toEqual(manual)
  })

  test('draws once per track and per entry to Auto, never during a manual selection or without a track', () => {
    const random = vi.fn()
      .mockReturnValueOnce(.01).mockReturnValueOnce(.66).mockReturnValueOnce(.99).mockReturnValueOnce(.24)
    const empty = resolveKaraokeLook(undefined, null, 'auto', random)
    expect(empty.style).toBeUndefined()
    expect(random).not.toHaveBeenCalled()

    const first = resolveKaraokeLook(empty, 'track-a', 'auto', random)
    expect(first.style).toBe('prism')
    for (let i = 0; i < 50; i++) expect(resolveKaraokeLook(first, 'track-a', 'auto', random)).toBe(first)
    expect(random).toHaveBeenCalledTimes(1)

    const second = resolveKaraokeLook(first, 'track-b', 'auto', random)
    expect(second.style).toBe('neon')
    const manual = resolveKaraokeLook(second, 'track-b', 'silk', random)
    expect(manual.style).toBe('silk')
    expect(resolveKaraokeLook(manual, 'track-a', 'silk', random).style).toBe('silk')
    expect(random).toHaveBeenCalledTimes(2)
    const automatic = resolveKaraokeLook(manual, 'track-b', 'auto', random)
    expect(automatic.style).toBe('bloom')
    expect(resolveKaraokeLook(automatic, 'track-a', 'auto', random).style).toBe('orbit')
    expect(random).toHaveBeenCalledTimes(4)
  })

  test('disabling word sync, visual effects or motion hides the look without changing the selected roll', () => {
    const auto = resolveKaraokeLook(undefined, 'track-a', 'auto', () => .77)
    const saved = DEFAULT_SETTINGS.lyrics
    expect(auto.style).toBe('comet')
    expect(activeKaraokeStyle(saved, true, false, auto.style)).toBe('comet')
    expect(activeKaraokeStyle(saved, false, false, auto.style)).toBeUndefined()
    expect(activeKaraokeStyle(saved, true, true, auto.style)).toBeUndefined()
    expect(activeKaraokeStyle({ ...saved, wordSync: false }, true, false, auto.style)).toBeUndefined()
    expect(activeKaraokeStyle({ ...saved, effects: false }, true, false, auto.style)).toBeUndefined()
    expect(activeKaraokeStyle(saved, true, false, auto.style)).toBe('comet')
    expect(saved.karaokeStyle).toBe('auto')
  })
})

describe('karaoke looks', () => {
  test('manual looks require timing, motion and both toggles, without changing the saved preference', () => {
    for (const karaokeStyle of KARAOKE_STYLES.filter(style => style !== 'auto')) {
      const saved = { ...DEFAULT_SETTINGS.lyrics, karaokeStyle }
      expect(activeKaraokeStyle(saved, true, false, karaokeStyle)).toBe(karaokeStyle)
      expect(activeKaraokeStyle(saved, false, false, karaokeStyle)).toBeUndefined()
      expect(activeKaraokeStyle(saved, true, true, karaokeStyle)).toBeUndefined()
      expect(activeKaraokeStyle({ ...saved, effects: false }, true, false, karaokeStyle)).toBeUndefined()
      expect(activeKaraokeStyle({ ...saved, wordSync: false }, true, false, karaokeStyle)).toBeUndefined()
      expect(saved.karaokeStyle).toBe(karaokeStyle)
    }
  })
  test('short words track audio directly, long holds remain monotone and retain both endpoints', () => {
    expect(visualWordProgress(.76, 240)).toBe(.76)
    for (const duration of [85, 321, 560, 850, 3500]) {
      const samples = Array.from({ length: 101 }, (_, i) => visualWordProgress(i / 100, duration))
      expect(samples[0]).toBe(0)
      expect(samples[100]).toBe(1)
      expect(samples.every((v, i) => !i || v > samples[i - 1]!)).toBe(true)
    }
  })
  test('a preview has a lead-in, sweep and rest, independent of the playhead', () => {
    expect(previewProgress(200)).toBe(0)
    expect(previewProgress(1300)).toBeGreaterThan(.25)
    expect(previewProgress(2500)).toBe(1)
    expect(previewProgress(3200)).toBe(0)
  })
  test('unchanged progress is not rewritten; seeks clear every state on the word', () => {
    let value = ''
    let writes = 0
    const element = {
      style: {
        getPropertyValue: () => value,
        setProperty: (_: string, v: string) => { value = v; writes++ },
        removeProperty: () => { value = ''; writes++ },
      },
      dataset: {},
    } as unknown as HTMLElement
    expect(paintWord(element, 0, false, false)).toBe(false)
    expect(writes).toBe(0)
    expect(paintWord(element, .4, true, true)).toBe(true)
    expect(paintWord(element, 1, false, true)).toBe(false)
    for (let i = 0; i < 300; i++) paintWord(element, 1, false, true)
    expect(writes).toBe(2)
    paintWord(element, 0, false, false)
    expect(writes).toBe(3)
    expect(element.dataset).toEqual({})
    expect(paintWord(element, .4, true, true)).toBe(true)
  })
  test('calm looks never produce bursts and expressive looks leave a word in between', () => {
    for (const style of KARAOKE_STYLES) {
      expect(hasWordSparks(style)).toBe(Boolean(sparkForWord(style, 0) || sparkForWord(style, 1)))
    }
    expect(sparkForWord('silk', 0)).toBeUndefined()
    expect(sparkForWord('comet', 0)).toBe('velocity')
    expect(sparkForWord('comet', 1)).toBeUndefined()
  })

  test('static words can be skipped without changing holds, gaps, boundaries or reverse seeks', () => {
    const words = [
      { text: 'a', begin: 100, end: 800 },
      { text: 'b', begin: 380, end: 620 },
      { text: 'c', begin: 890, end: 1040 },
    ]
    const sample = (ms: number) => words.map((word, i) => {
      const p = wordProgressAt(word, ms)
      return { p, active: leadWordAt(words, ms) === i && p > 0 && p < 1 }
    })
    let previous: number | null = null
    const held = sample(0)
    for (const now of [500, 620, 799, 800, 810, 890, 900, 1040, 1150, 890, 150, 100, 0, 1300, 0]) {
      const full = sample(now)
      words.forEach((word, i) => {
        if (needsWordPaint(word, previous, now)) held[i] = full[i]
      })
      expect(held).toEqual(full)
      previous = now
    }
    expect(words.filter(word => needsWordPaint(word, 120, 136))).toHaveLength(1)
    expect(words.some(word => needsWordPaint(word, 810, 872))).toBe(false)
  })

  test('short semantic motif words stay visible long enough to read and reset cleanly', () => {
    const shortWord = { text: 'сон', begin: 10_000, end: 10_280 }
    const win = motifWindow(shortWord, 9_200)
    expect(win.begin).toBe(10_000 - MOTIF_ANTICIPATION_MS)
    expect(win.end - win.begin).toBeGreaterThanOrEqual(MIN_MOTIF_DURATION_MS)
    // Clamped to line start when the motif is the very first word of a line.
    expect(motifWindow({ text: 'сон', begin: 1000, end: 1250 }, 950).begin).toBe(950)

    // Still active well after the 280ms word ends, then cleanly reaches 1.
    expect(motifProgressAt(shortWord, 9_700, 9_200)).toBe(0)
    const afterWordEnd = motifProgressAt(shortWord, 10_700, 9_200)
    expect(afterWordEnd).toBeGreaterThan(0.4)
    expect(afterWordEnd).toBeLessThan(0.8)
    expect(motifProgressAt(shortWord, win.end, 9_200)).toBe(1)
    expect(needsMotifPaint(shortWord, 10_600, 10_650, 9_200)).toBe(true)
    expect(needsMotifPaint(shortWord, win.end + 50, win.end + 100, 9_200)).toBe(false)

    // paintWord drives --motif-p & data-motif-active independently from data-word-active.
    const props = new Map<string, string>()
    const el = {
      style: {
        getPropertyValue: (k: string) => props.get(k) ?? '',
        setProperty: (k: string, v: string) => { props.set(k, v) },
        removeProperty: (k: string) => { props.delete(k) },
      },
      dataset: { motif: 'dream' } as Record<string, string>,
    } as unknown as HTMLElement

    // Active motif after word itself finished (word progress = 1, active = false, motifProgress = 0.6).
    paintWord(el, 1, false, true, 0.6)
    expect(el.dataset.wordActive).toBeUndefined()
    expect(el.dataset.motifActive).toBe('true')
    expect(props.get('--motif-p')).toBe('0.6000')

    // 4-arg fallback (e.g. LyricsStudio preview) mirrors wordActive onto motifActive.
    paintWord(el, 0.5, true, true)
    expect(el.dataset.motifActive).toBe('true')
    expect(props.has('--motif-p')).toBe(false)

    // Full clear removes motif state cleanly.
    paintWord(el, 0, false, false)
    expect(el.dataset.motifActive).toBeUndefined()
    expect(props.has('--motif-p')).toBe(false)
  })
})
