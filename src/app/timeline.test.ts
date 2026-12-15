import { describe, expect, it } from 'vitest'
import { chapterAt, chapterMarkers, orderedChapters, parseSeekTime } from './timeline'

describe('go to time, with an explicit range and frozen origin', () => {
  it.each([
    ['0', 0], ['91', 91], [' 1:31 ', 91], ['03:07', 187], ['00:03:07', 187],
    ['02:10:05', 7805], ['124:00', 7440], ['1:02,5', 62.5], ['3.75', 3.75],
    ['+15', 60.25], ['-0:05', 40.25], ['−4,5', 40.75], ['+00:03:00', 225.25],
  ])('parses %s', (text, expected) => {
    expect(parseSeekTime(text as string, 8500, 45.25)).toBe(expected)
  })

  it('refuses malformed and out-of-range values without defaulting to zero or the next track', () => {
    for (const text of ['', ' ', '-46', '3:13', '0:90', '1:2', '1::20', '1:60:00', '1:02:60',
      '1:00:00:00', '10:5.2', '1e2', 'Inf', 'NaN', '0x10', '++5', '−', '1,', '1.0000', '.5', '1 sec']) {
      expect(parseSeekTime(text, 192, 45)).toBeNull()
    }
    expect(parseSeekTime('3:12', 192, 0)).toBe(192)
    expect(parseSeekTime('+1', Infinity, 42)).toBeNull()
    expect(parseSeekTime('1', 0, 0)).toBeNull()
    expect(parseSeekTime('-1', 32, NaN)).toBeNull()
  })
})

describe('chapter controls respect the existing metadata only', () => {
  const chapters = [
    { startSec: 83, title: 'Вечер' }, { startSec: 15, title: '  Рассвет ' }, { startSec: 83, title: 'Дубль' },
    { startSec: 200, title: 'За концом' }, { startSec: NaN, title: 'Неизвестно' },
    { startSec: -10, title: 'До начала' }, { startSec: 187, title: '' },
  ]
  it('normalizes a copy, preserving the first label at any duplicated timestamp', () => {
    const next = orderedChapters(chapters, 192)
    expect(next).toEqual([{ startSec: 15, title: 'Рассвет' }, { startSec: 83, title: 'Вечер' }, { startSec: 187, title: '' }])
    expect(chapters[0].title).toBe('Вечер')
    expect(orderedChapters(undefined, 192)).toEqual([])
    expect(orderedChapters(chapters, 0)).toEqual([])
    expect(orderedChapters(chapters, Infinity)).toEqual([])
  })
  it('does not present a chapter before its actual start', () => {
    const cues = orderedChapters(chapters, 192)
    expect([0, 14.999, 15, 82.99, 83, 186.999, 187, 200].map(t => chapterAt(cues, t))).toEqual([-1, -1, 0, 0, 1, 1, 2, 2])
    expect(chapterAt([], 0)).toBe(-1)
  })
  it('avoids overcrowding the waveform without dropping any navigation targets', () => {
    const cues = Array.from({ length: 600 }, (_, startSec) => ({ startSec, title: '' }))
    const marks = chapterMarkers(cues, 600, 322)
    expect(marks.length).toBeGreaterThan(8)
    expect(marks.length).toBeLessThan(35)
    expect(marks.every((v, i) => v > 0 && v < 1 && (!i || (v - marks[i - 1]) * 322 >= 9.9))).toBe(true)
    expect(cues).toHaveLength(600)
    expect(chapterMarkers(cues, 0, 322)).toEqual([])
    expect(chapterMarkers(cues, 600, 0)).toEqual([])
  })
})
