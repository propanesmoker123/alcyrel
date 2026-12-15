import { describe, expect, test } from 'vitest'
import type { Lyrics } from '../vk/models'
import { lyricsMatch, lyricsMatchScore, sameArtist, searchQueryFor } from './match'
import { parseLrc, parseNeteaseYrc, spotifyLines } from './parse'
import { checkedLyrics, sameVerses } from './quality'
import { lrclibLyrics } from './sources'

const song = { artist: 'Écho', title: 'Ёлки', duration: 150 }
const version = (suffix: string) => ({ ...song, title: song.title + ' ' + suffix })
const text = (...rows: string[]): Lyrics => ({ synced: true, lines: rows.map((text, i) => ({ text, begin: 500 + i * 800 })) })

describe('recording identity', () => {
  test('handles case, compatibility characters, ё and guest credit placement', () => {
    expect(lyricsMatch(version('(feat. Night)'), { artist: 'ÉCHO & Night', title: 'Елки', duration: 151 })).toBe(true)
    expect(lyricsMatch({ ...song, artist: 'Ｎｉｇｈｔ' }, { ...song, artist: 'night' })).toBe(true)
    expect(sameArtist('AC/DC', 'AC')).toBe(false)
    expect(sameArtist('Ada, Max', 'Scott, Max')).toBe(false)
    expect(sameArtist('Ada feat. Max', 'Max')).toBe(false)
    expect(sameArtist('Ada feat. Max', 'Ada')).toBe(true)
  })

  test.each([
    ['(лайв)', '(Live)'], ['— Акустическая версия', '(Acoustic)'],
    ['(ремикс)', '(Remix)'], ['(кавер)', '(Cover)'],
    ['- Radio Edit', '(Radio Edit)'], ['- DJ Night Remix', '(DJ Night Remix)'],
    ['(slowed + reverb)', '(Slowed & Reverb)'],
  ])('keeps %s distinct from the studio master', (a, b) => {
    expect(lyricsMatch(version(a), song)).toBe(false)
    expect(lyricsMatch(version(a), version(b))).toBe(true)
  })

  test('preserves a version in the VK subtitle only once', () => {
    const remix = { ...song, subtitle: 'DJ Sun Remix' }
    expect(lyricsMatch(remix, version('(DJ Sun Remix)'))).toBe(true)
    expect(lyricsMatch(remix, version('(DJ Moon Remix)'))).toBe(false)
    expect(lyricsMatch(remix, song)).toBe(false)
    expect(searchQueryFor({ ...version('(Live)'), subtitle: 'Лайв' }).title).toBe('Ёлки (Live)')
  })

  test('scores a measured close match highest; swapping two fields needs a measured duration', () => {
    const score = (duration: number) => lyricsMatchScore(song, { ...song, duration })
    expect(score(150)).toBeGreaterThan(score(153))
    expect(score(153)).toBeGreaterThan(score(0))
    expect(score(156)).toBe(0)
    expect(lyricsMatch({ ...song, duration: 32 }, { ...song, duration: 35 })).toBe(false)
    const swapped = { artist: song.title, title: song.artist }
    expect(lyricsMatch(song, { ...swapped, duration: 150 })).toBe(true)
    expect(lyricsMatch(song, { ...swapped, duration: 0 })).toBe(false)
  })

  test.each([{ artistName: 'Other' }, { trackName: 'Ёлки (Live)' }, { duration: 230 }, { artistName: undefined }])(
    'validates even a single-result response; never infers absent metadata from the query (%j)', async patch => {
      const record = { artistName: song.artist, trackName: song.title, duration: 150 }
      const result = await lrclibLyrics(song, async url => JSON.stringify(url.includes('/api/get')
        ? { ...record, ...patch, syncedLyrics: '[00:01.00]Wrong' }
        : [
            { ...record, duration: 153, syncedLyrics: '[00:01.00]Farther' },
            { ...record, duration: 149, syncedLyrics: '[00:01.00]Closer' },
          ]))
      expect(result?.lines[0]?.text).toBe('Closer')
    })
})

describe('real cues or readable text, never guessed timings', () => {
  test('a damaged rich layer cannot hide the fallback LRC or plain text in the same response', async () => {
    const result = (syncedLyrics: string) => lrclibLyrics(song, async url => url.includes('/api/get')
      ? JSON.stringify({ artistName: song.artist, trackName: song.title, duration: 150,
          lyricsfile: "lines:\n- text: ♪\n  start_ms: 0\n", syncedLyrics, plainLyrics: 'Plain fallback' })
      : '[]')
    expect((await result('[00:01.00]Real time'))?.lines[0]).toMatchObject({ text: 'Real time', begin: 1000 })
    expect((await result('[00:01.00]♪'))?.lines).toEqual([{ text: 'Plain fallback' }])
  })

  test('Spotify retains untimed verses, refuses broken syllables and preserves groups', () => {
    const intro = { startTimeMs: 0, words: 'intro' }
    for (const startTimeMs of [undefined, '', -1, Number.NaN]) {
      expect(spotifyLines({ syncType: 'LINE_SYNCED', lines: [intro, { words: 'verse', startTimeMs }] }))
        .toEqual({ synced: false, lines: [{ text: 'intro' }, { text: 'verse' }] })
    }
    const result = spotifyLines({ syncType: 'SYLLABLE_SYNCED', lines: [
      { startTimeMs: 0, words: 'a b', syllables: [{ numChars: 3, startTimeMs: 0 }] },
      { startTimeMs: 800, words: 'c d', syllables: [{ numChars: 1, startTimeMs: 800 }] },
      { startTimeMs: 1700, words: 'e f', syllables: [{ numChars: 3, startTimeMs: 300 }] },
    ] })
    expect(result.lines[0].words).toEqual([{ text: 'a b', begin: 0, end: 800 }])
    expect(result.lines[1].words).toBeUndefined()
    expect(result.lines[2].words).toBeUndefined()
  })

  test('keeps grouped timestamps together for LRC and YRC', () => {
    const lrc = parseLrc('[00:01.00]<00:01.00>Hello night<00:02.20>awake')
    const yrc = parseNeteaseYrc('[1000,1800](1000,1200,0)Hello night(2200,600,0)awake')
    for (const lines of [lrc, yrc]) {
      expect(lines[0].words).toHaveLength(2)
      expect(lines[0].words?.[0]).toEqual({ text: 'Hello night', begin: 1000, end: 2200 })
    }
  })

  test.each([undefined, -1, 200, 500, Number.NaN, Infinity, 36_000])('degrades bad line time %s to plain text', begin => {
    const lines = [{ text: 'a', begin: 500 }, { text: 'b', begin }]
    expect(checkedLyrics({ synced: true, lines }, 30)).toEqual({ synced: false, lines: [{ text: 'a' }, { text: 'b' }] })
  })

  test('strips incomplete, implausibly dense or mismatched word tags without breaking valid lines', () => {
    const result = checkedLyrics({ synced: true, lines: [
      { text: 'a b', begin: 0, words: [{ text: 'a', begin: 0 }] },
      { text: 'c', begin: 500, words: [{ text: 'd', begin: 500 }] },
      { text: 'a b c', begin: 900, words: ['a', 'b', 'c'].map((text, i) => ({ text, begin: 900 + i })) },
      { text: 'd', begin: 1300, words: [{ text: 'd', begin: 1299 }] },
      { text: 'E!', begin: 1700, words: [{ text: 'e', begin: 1700, end: 2100 }] },
    ] })
    expect(result?.synced).toBe(true)
    expect(result?.lines.map(line => line.words?.length)).toEqual([undefined, undefined, undefined, undefined, 1])
  })

  test('a music glyph alone is not evidence of instrumentals', () => {
    expect(checkedLyrics(text('♪', '…'))).toBeNull()
    expect(checkedLyrics({ ...text('♪'), instrumental: true })).toEqual({ synced: false, instrumental: true, lines: [] })
  })

  test('checks segmentation, order and repeated hooks when replacing a native transcript', () => {
    expect(sameVerses(text('Ёлки, снег'), text('елки', 'снег'))).toBe(true)
    expect(sameVerses(text('a', 'b', 'c'), text('a', 'b', 'c', 'd'))).toBe(true)
    expect(sameVerses(text('one', 'hook', 'three'), text('hook', 'hook', 'hook'))).toBe(false)
    expect(sameVerses(text('a', 'b', 'c'), text('c', 'b', 'a'))).toBe(false)
  })
})
