import { describe, expect, it } from 'vitest'
import { runFind } from '../lib/panelFind'
import { createRanker, listeningReport, shareText } from './listeningReport'
import { initials, rankingFindPlan, rankingPage, rankingTarget } from './rankingFind'

const songs = [
  { title: 'Волны', artist: 'Море', plays: 5 },
  { title: 'Туман', artist: 'Тихий сад', plays: 5 },
  { title: 'Тихий ветер', artist: 'Лёд и соль', plays: 4 },
  { title: 'Après la pluie', artist: 'Eaux', plays: 3 },
  { title: 'Волны (Live)', artist: 'Море', plays: 3 },
  { title: 'Волны', artist: 'Луна', plays: 2 },
  { title: 'Свет', artist: 'Созвездие', plays: 1 },
]

function query(value: string) {
  const plan = rankingFindPlan(songs, value)
  const indices: number[] = []
  if (plan) runFind(plan, hits => indices.push(...hits), () => 0)
  return indices
}

describe('local ranking lookup', () => {
  it('respects titles, artists and edition while keeping the original places', () => {
    expect(query('ВОЛНЫ')).toEqual([0, 4, 5])
    expect(query('live волны море')).toEqual([4])
    expect(query('море Луна')).toEqual([])
    expect(query('лед ветер')).toEqual([2])
    expect(query('apres eaux')).toEqual([3])
    expect(query('.*')).toEqual([])
    expect(rankingFindPlan(songs, '   ')).toBeNull()
  })
  it('supports direct # and № addressing with no substring fallback', () => {
    expect(query('№ 3')).toEqual([2])
    expect(query(' #7 ')).toEqual([6])
    expect(query('#0')).toEqual([])
    expect(query('#08')).toEqual([])
    expect(query('#10000000000000000000000')).toEqual([])
  })
  it('keeps pages bounded and supports moving by a page or across page boundaries', () => {
    expect(rankingPage(0, 4)).toEqual({ page: 0, start: 0, end: 0, pages: 0 })
    expect(rankingPage(21, 20)).toEqual({ page: 2, start: 16, end: 21, pages: 3 })
    expect(rankingPage(8, -1)).toEqual({ page: 0, start: 0, end: 8, pages: 1 })
    expect(rankingTarget('ArrowDown', 7, 42)).toBe(8)
    expect(rankingTarget('ArrowUp', 0, 42)).toBe(0)
    expect(rankingTarget('PageUp', 19, 42)).toBe(11)
    expect(rankingTarget('PageDown', 37, 42)).toBe(41)
    expect(rankingTarget('Home', 33, 42)).toBe(0)
    expect(rankingTarget('End', 33, 42)).toBe(41)
    expect(rankingTarget('Enter', 1, 42)).toBeNull()
    expect(rankingTarget('ArrowDown', 0, 0)).toBeNull()
  })
  it('keeps artist initials local and short', () => {
    expect(initials('Лёд и соль')).toBe('ЛИ')
    expect(initials('Ночь')).toBe('НО')
    expect(initials(' A / B ')).toBe('AB')
    expect(initials('♪')).toBe('')
    expect(initials('عمر')).toBe('عم')
  })
})

describe('expanded ranking', () => {
  const days = [{ day: 50, services: { vk: { plays: 23, seconds: 1450 } }, songs }]
  it('has a stable top five and does not change the default report or exported preview', () => {
    const original = listeningReport(days, 7, 50)
    const expanded = listeningReport(days, 7, 50, createRanker('all'))
    expect(expanded.songs).toHaveLength(7)
    expect(expanded.artists).toHaveLength(6)
    expect(original.songs).toEqual(expanded.songs.slice(0, 5))
    expect(original.artists).toEqual(expanded.artists.slice(0, 5))
    expect(shareText(expanded, true)).toEqual(shareText(original, true))
    expect(shareText(expanded, true)).not.toContain('Созвездие')
    expect(songs[0].plays).toBe(5)
  })
  it('distinguishes ambiguous boundaries and only returns known fields without mutating input', () => {
    const source = [
      { title: 'C', artist: 'AB', plays: 1, extra: 99 },
      { title: 'BC', artist: 'A', plays: 2 },
      { title: ' c ', artist: ' aB ', plays: 2 },
      { title: ':bc', artist: 'a', plays: 3 },
      { title: 'bc', artist: 'a:', plays: 4 },
      { title: 'Май', artist: 'ЛЁД', plays: 2 },
      { title: 'Май', artist: 'лёд', plays: 5 },
    ]
    const list = createRanker('all')([{ ...days[0], songs: source }]).songs
    expect(list.map(song => song.plays)).toEqual([7, 4, 3, 3, 2])
    expect(list[2]).toEqual({ title: 'C', artist: 'AB', plays: 3 })
    expect(list[1]).not.toBe(source[4])
    expect(source[0].plays).toBe(1)
  })
  it('does not re-sort during time ticks and re-ranks after a counted play', () => {
    const rank = createRanker('all')
    const rows = rank(days)
    expect(rank([{ ...days[0], services: { vk: { plays: 23, seconds: 1460 } } }]).songs).toBe(rows.songs)
    const more = [...songs, { title: 'Новый', artist: 'Море', plays: 10 }]
    expect(rank([{ ...days[0], songs: more }]).songs[0].title).toBe('Новый')
    expect(rank([]).songs).toEqual([])
  })
})
