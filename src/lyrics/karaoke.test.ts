import { describe, expect, test } from 'vitest'
import { DEFAULT_SETTINGS, KARAOKE_STYLES } from '../lib/settings'
import { activeKaraokeStyle, hasWordSparks, needsWordPaint, paintWord, previewProgress, sparkForWord, visualWordProgress } from './karaoke'
import { wordProgressAt } from './timing'
import { leadWordAt } from './meaning'

describe('karaoke looks', () => {
  test('manual looks require timing, motion and both toggles, without changing the saved preference', () => {
    for (const karaokeStyle of KARAOKE_STYLES) {
      const saved = { ...DEFAULT_SETTINGS.lyrics, karaokeStyle }
      expect(activeKaraokeStyle(saved, true, false)).toBe(karaokeStyle)
      expect(activeKaraokeStyle(saved, false, false)).toBeUndefined()
      expect(activeKaraokeStyle(saved, true, true)).toBeUndefined()
      expect(activeKaraokeStyle({ ...saved, effects: false }, true, false)).toBeUndefined()
      expect(activeKaraokeStyle({ ...saved, wordSync: false }, true, false)).toBeUndefined()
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
})
