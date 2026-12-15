import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Track } from '../vk/models'
import type { LocalPlaylist } from './localPlaylists'
import {
  orderPlaylists, orderTracks, playlistCount, playlistDate, runShelfSearch, runningTime, songCaption, trackCount,
  type ShelfHit, type ShelfRow,
} from './shelf'

function item(title: string, artist: string, duration: number, subtitle?: string) {
  return { title, artist, duration, subtitle, id: 1, key: 'same' } as Track
}
function list(title: string, n: number, songs: Track[]): LocalPlaylist {
  return { title, createdAt: n, tracks: songs, id: title }
}
const a = item('Туман 2', 'Лёд и соль', 320)
const b = item('Туман 10', 'Лёд и соль', 140, 'Live')
const c = item('Après la pluie', 'Eaux', 208)
const d = item('Подъём', 'Тёплый май', 0)
const e = item('Север', '', 210)
const live = { ...a, isLive: true }
const tracks = [c, a, b, d, e, a]
const first = list('Камни в воде', 1700000000000, [a, b])
const second = list('Дорога', 1200000000000, [a, c, e])
const previous = list('Плейлист 11', NaN, [e])
const other = list('Плейлист 2', 0, [])
const albums = [previous, first, second, other]
function find(rows: ShelfRow[], query: string) {
  let matches: ShelfHit[] = []
  runShelfSearch(rows, query, value => { matches = value }, undefined, () => 0)
  return matches
}

describe('local shelf labels', () => {
  it('does not present partial lengths as a listening total', () => {
    expect(runningTime([])).toBe('')
    expect(runningTime([a, b])).toBe('7 мин')
    expect(runningTime([{ duration: .6 }])).toBe('< 1 с')
    expect(runningTime([{ duration: 12.95 }])).toBe('12 с')
    for (const t of [live, d, { duration: NaN }, { duration: Infinity }, { duration: -1 }]) expect(runningTime([a, t])).toBe('')
  })
  it('keeps damaged dates out of the card', () => {
    for (const dt of [0, -1, NaN, Infinity, 1e17, undefined as never]) expect(playlistDate(dt)).toBe('')
    expect(playlistDate(first.createdAt)).toContain('2023')
  })
  it('uses the right Russian noun and the edition supplied on the recording', () => {
    expect(trackCount(22)).toBe('22 трека')
    expect(trackCount(111)).toBe('111 треков')
    expect(playlistCount(21)).toBe('21 плейлист')
    expect(playlistCount(13)).toBe('13 плейлистов')
    expect(songCaption(b)).toBe('Лёд и соль — Туман 10 (Live)')
    expect(songCaption(e)).toBe('Север')
    expect(songCaption({ ...e, artist: undefined as never })).toBe('Север')
  })
})

describe('local order leaves the saved queue and its duplicate occurrences untouched', () => {
  it('orders by artist, natural title or duration with unknown length last', () => {
    expect(orderTracks(tracks, 'source')).toBe(tracks)
    expect(orderTracks([b, a], 'title')).toEqual([a, b])
    expect(orderTracks([a, e, a, b], 'artist')).toEqual([a, a, b, e])
    expect(orderTracks([a, d, c, b, live], 'short')).toEqual([b, c, a, d, live])
    expect(orderTracks([a, d, c, b, live], 'long')).toEqual([a, c, b, d, live])
    expect(orderTracks(tracks, 'short')).toEqual([b, c, e, a, a, d])
    expect(tracks).toEqual([c, a, b, d, e, a])
  })
  it('never sends invalid dates to the front of a chronological list', () => {
    expect(orderPlaylists(albums, 'source')).toBe(albums)
    expect(orderPlaylists(albums, 'count')).toEqual([second, first, previous, other])
    expect(orderPlaylists(albums, 'oldest')).toEqual([second, first, previous, other])
    expect(orderPlaylists([previous, other], 'title')).toEqual([other, previous])
    expect(albums).toEqual([previous, first, second, other])
  })
})

describe('local matching', () => {
  afterEach(() => vi.useRealTimers())
  it('understands accents and versions and retains positions, not just track IDs', () => {
    expect(find(tracks, 'соль туМАН')).toEqual([{ index: 1 }, { index: 2 }, { index: 5 }])
    expect(find(tracks, 'ЛЕД live')).toEqual([{ index: 2 }])
    expect(find(tracks, 'eaux apres')).toEqual([{ index: 0 }])
    expect(find(tracks, ' .* ')).toEqual([])
    expect(find(tracks, 'май')).toEqual([{ index: 3 }])
    expect(find(tracks, 'маи')).toEqual([])
    expect(find(tracks, 'undefined')).toEqual([])
  })
  it('matches either a playlist title or one song, never a mixture of two tracks', () => {
    expect(find(albums, 'Камни')).toEqual([{ index: 1 }])
    expect(find(albums, 'ЛЕД')).toEqual([{ index: 1, song: a }, { index: 2, song: a }])
    expect(find(albums, 'лед live')).toEqual([{ index: 1, song: b }])
    expect(find(albums, 'лед pluie')).toEqual([])
    expect(find(albums, 'Камни туман')).toEqual([])
    expect(find(albums, 'ПлеЙлист 2')).toEqual([{ index: 3 }])
  })
  it('yields and cancels inside one giant collection without publishing partial results', () => {
    vi.useFakeTimers()
    let time = 0
    const clock = () => { time += 5; return time }
    const items = [list('Один', 20, [a]), list('Два', 10, [...Array<Track>(5000).fill(c), a])]
    const done = vi.fn()
    const stop = runShelfSearch(items, 'лед', done, undefined, clock)
    expect(done).not.toHaveBeenCalled()
    vi.advanceTimersToNextTimer()
    stop()
    vi.runAllTimers()
    expect(done).not.toHaveBeenCalled()
    runShelfSearch(items, 'лед', done, undefined, clock)
    vi.runAllTimers()
    expect(done).toHaveBeenCalledTimes(1)
    expect(done).toHaveBeenCalledWith([{ index: 0, song: a }, { index: 1, song: a }])
  })
})
