import { describe, expect, it } from 'vitest'
import { duration, listeningReport, rankedCoverLookup, rankedSongKey, recentSongCovers } from './listeningReport'
import type { ListeningDay } from './stats'

describe('ranked track artwork', () => {
  const cover = (name: string) => ({
    s: 'https://artwork.example/' + name + '-s.webp',
    m: 'https://artwork.example/' + name + '-m.webp',
    l: 'https://artwork.example/' + name + '-l.webp',
  })

  it('only considers the visible songs, keeps the newest cover across batches, and stops after the last requested edition', () => {
    const studio = rankedSongKey('B', 'Rain')
    const live = rankedSongKey('B', 'Rain (Live)')
    const tail = { get artist(): string { throw new Error('unnecessary scan') }, title: 'After' }
    const items = [
      { title: 'Rain', artist: 'B', cover: cover('new') },
      ...Array.from({ length: 127 }, (_, i) => ({ title: 'Other ' + i, artist: 'C', cover: cover('other') })),
      { title: 'Rain', artist: 'B', cover: cover('old') },
      { title: 'Rain', artist: 'B', subtitle: 'Live', cover: cover('live') },
      tail,
    ]
    const lookup = rankedCoverLookup(items, [
      { artist: 'b', title: 'Rain' },
      { artist: ' B ', title: 'Rain' },
      { artist: 'B', title: 'Rain (Live)' },
    ])
    expect(lookup.step()).toBe(false)
    expect([...lookup.covers]).toEqual([[studio, cover('new').s]])
    expect(lookup.step()).toBe(true)
    expect([...lookup.covers]).toEqual([[studio, cover('new').s], [live, cover('live').s]])
    expect(lookup.step()).toBe(true)
  })

  it('never visits history for artist-only or empty pages', () => {
    const tail = { get artist(): string { throw new Error('unnecessary scan') }, title: 'After' }
    expect(rankedCoverLookup([tail], []).step()).toBe(true)
    expect(rankedCoverLookup([], [{ artist: 'A', title: 'B' }]).step()).toBe(true)
  })

  it('does not fill missing covers from a different artist, edition, or old page', () => {
    const key = rankedSongKey('Band', 'Rain')
    const request = [{ artist: 'Band', title: 'Rain' }]
    const full = rankedCoverLookup([{ ...request[0], cover: cover('old') }], request)
    expect(full.step()).toBe(true)
    const replacement = rankedCoverLookup([
      ...Array.from({ length: 320 }, () => ({ title: 'Rain', artist: 'Someone else', cover: cover('other') })),
      { title: 'Rain', artist: 'Band', subtitle: 'Live', cover: cover('live') },
    ], request)
    expect([replacement.step(), replacement.step(), replacement.step()]).toEqual([false, false, true])
    expect(replacement.covers.size).toBe(0)
    expect(full.covers.get(key)).toBe(cover('old').s)
  })

  it('reuses the latest existing small cover, matching exact title, artist, and edition', () => {
    const covers = recentSongCovers([
      { title: ' Дождь ', subtitle: 'Live', artist: 'Ветер    и дождь', cover: cover('live') },
      { title: 'дождь', subtitle: 'live', artist: 'ВЕТЕР И ДОЖДЬ', cover: cover('old') },
      { title: 'Дождь', artist: 'Ветер и дождь', cover: cover('studio') },
      { title: 'Дождь', artist: 'Другой', cover: cover('other') },
    ])
    expect(covers.get(rankedSongKey('ветер и дождь', 'Дождь (Live)'))).toBe(cover('live').s)
    expect(covers.get(rankedSongKey('ветер и дождь', 'дождь'))).toBe(cover('studio').s)
    expect(covers.get(rankedSongKey('ветер и дождь', 'Дождь (Radio Edit)'))).toBeUndefined()
    expect(covers.get(rankedSongKey('Другой', 'Дождь'))).toBe(cover('other').s)
  })
  it('falls back when there is no known artist or valid cached image without fetching', () => {
    const covers = recentSongCovers([
      { title: 'Rain', artist: '', cover: cover('unknown') },
      { title: 'Legacy', cover: cover('legacy') } as unknown as Parameters<typeof recentSongCovers>[0][number],
      { title: 'Snow', artist: 'Band' },
      { title: 'Hail', artist: 'Band', cover: { s: 'https://artwork.example/default_avatar.png', m: '', l: '' } },
      { title: 'Mist', artist: 'Band', cover: { s: 'file:///not-an-artwork.png', m: cover('medium').m, l: '' } },
    ])
    expect([...covers.values()]).toEqual([cover('medium').m])
  })
})

const hours = (h:number, n:number) => Array.from({length:24}, (_,i)=>i === h ? n : 0)
const row = (day: number, seconds: number, hours?: number[]): ListeningDay =>
  ({ day, services: { sc: { seconds, plays: 2 } }, hours })

describe('local listening insights', () => {
  it('does not report peaks, percentages, or averages on a cold start', () => {
    expect(listeningReport([], 7, 30)).toMatchObject({
      averageDay: null, delta: null, bestHour: null, currentStreak: 0, namedPlays: 0, timedSeconds: 0,
    })
    expect(duration(.4)).toBe('< 1 с')
  })
  it('does not count an empty day as listening time', () => {
    const days = [{ day: 30, services: {} }, row(29, 60)]
    expect(listeningReport(days, 7, 30)).toMatchObject({ activeDays: 1, averageDay: 60, currentStreak: 0 })
  })
  it('keeps service totals when legacy days have no hourly data or impossible timing', () => {
    const data = [row(30, 90, hours(3, 60)), row(29, 120), row(28, 10, hours(18, 20)), row(27, 20, [1,2])]
    expect(listeningReport(data, 7, 30)).toMatchObject({
      averageDay: 60, timedSeconds: 60, partialClock: true, seconds: 240, parts: [60, 0, 0, 0], delta: null,
    })
  })
  it('keeps midnight and the 06 / 12 / 18 boundaries distinct and excludes future data', () => {
    const rows = [0, 5, 6, 11, 12, 17, 18, 23].map((h,i) => row(30-i, h+1, hours(h, h+1)))
    const r = listeningReport([...rows, row(31, 1000, hours(1, 1000))], 30, 30)
    expect(r).toMatchObject({ bestHour: 23, timedSeconds: 100, partialClock: false, parts: [7,19,31,43], currentStreak: 8 })
  })
  it('measures the current streak separately from the record; avoids partial or tiny comparison bases', () => {
    const rows = [0, 2, 3, 4, 7].map(i => row(30-i, 100))
    expect(listeningReport(rows, 7, 30)).toMatchObject({ averageDay: 100, currentStreak: 1, longest: 3, delta: null })
    expect(listeningReport([...rows, row(17,100)], 7, 30).delta).toBe(100)
    expect(listeningReport([row(30, 60), row(17, .25)], 7, 30).delta).toBeNull()
  })
  it('uses only attributed plays for diversity and repeat counts', () => {
    const rows = [row(30, 100), row(29, 60), row(26, 20)]
    rows[0].songs = [{ title: 'Rain', artist: 'Soft', plays: 1 }]
    rows[1].songs = [{ title: ' rain ', artist: 'SOFT', plays: 1 }, { title: 'B', artist: '', plays: 1 }]
    expect(listeningReport(rows,7,30)).toMatchObject({ namedPlays: 3, plays: 6, distinctSongs: 2, distinctArtists: 1 })
  })
})
