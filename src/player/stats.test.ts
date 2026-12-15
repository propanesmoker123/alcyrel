import { beforeEach, expect, test, vi } from 'vitest'
import { loadJSON } from '../lib/persist'
import { createRanker, listeningReport, servicePercentages, shareText } from './listeningReport'
import { clearStats, initStats, localDay, recordListening, summarize, useListening } from './stats'

vi.mock('../lib/persist', () => ({
  loadJSON: vi.fn(),
  debouncedSaver: () => ({ save: vi.fn(), flush: vi.fn() }),
}))

beforeEach(clearStats)

test('rounded platform percentages add to 100 and preserve service order', () => {
  expect(servicePercentages([95, 67, 50, 33])).toEqual([39, 27, 20, 14])
  expect(servicePercentages([20, 20, 20])).toEqual([34, 33, 33])
  expect(servicePercentages([])).toEqual([])
})

test('calendar periods include today, count a repeat and prune data older than 365 days', () => {
  const day = localDay(new Date(2026, 11, 12, 0, 5))
  expect(day - localDay(new Date(2026, 11, 11, 23, 55))).toBe(1)
  for (const offset of [365, 364, 30, 29, 7, 6, 0]) recordListening('vk', 60, true, day - offset)
  recordListening('sc', 12, false, day)
  recordListening('spotify', 20, true, day)
  recordListening('vk', 60, true, day)
  const { days } = useListening.getState()
  expect(days).toHaveLength(6)
  expect(summarize(days, 7, day)).toMatchObject({
    activeDays: 2, seconds: 212, plays: 4, byService: { vk: { plays: 3, seconds: 180 }, sc: { seconds: 12, plays: 0 } },
  })
  expect(summarize(days, 30, day).activeDays).toBe(4)
  expect(summarize(days, 365, day).activeDays).toBe(6)
})

test('restores valid days only, without future or expired entries', async () => {
  const day = localDay()
  const services = { youtube: { seconds: 60, plays: 1 } }
  vi.mocked(loadJSON).mockResolvedValue([null, {}, { day, services }, { day: day - 365, services }, { day: day + 1, services },
    { day: day - 1, services: { vk: { plays: -1, seconds: null } } }])
  await initStats()
  expect(useListening.getState().days).toEqual([{ day, services }])
  clearStats()
  expect(useListening.getState().days).toEqual([])
})

test('time and plays are counted separately, without storing streaming or account data', () => {
  const song = { title: 'Волна', artist: 'Луна', subtitle: 'Live', key: 'secret-id', url: 'private-url' }
  recordListening('sc', 32, false, 100, song, 23)
  expect(useListening.getState().days[0].songs).toBeUndefined()
  recordListening('sc', 42, true, 100, song, 23)
  recordListening('vk', 53, true, 100, song, 21)
  const [day] = useListening.getState().days
  expect(day.songs).toEqual([{ artist: 'Луна', title: 'Волна (Live)', plays: 2 }])
  expect(day.hours?.[23]).toBe(74)
  expect(day.hours?.[21]).toBe(53)
  expect(JSON.stringify(day)).not.toMatch(/secret-id|private-url/)
})

test('refreshes elapsed time without rebuilding the ranking until a play is counted', () => {
  const rank = createRanker()
  const report = () => listeningReport(useListening.getState().days, 7, 100, rank)
  const song = { artist: 'Луна', title: 'Волна' }
  recordListening('sc', 100, true, 100, song)
  const first = report()
  recordListening('sc', 20, false, 100, song)
  expect(report().songs).toBe(first.songs)
  expect(report().seconds).toBe(120)
  recordListening('vk', 60, true, 100, song)
  expect(report().songs[0].plays).toBe(2)
  clearStats()
  expect(report().songs).toEqual([])
})

test('keeps old totals and ignores broken optional detail instead of inventing a ranking', async () => {
  const day = localDay()
  const services = { sc: { seconds: 200, plays: 3 } }
  vi.mocked(loadJSON).mockResolvedValue([{ day, services }, { day: day - 1, services, hours: 0, songs: false },
    { day: day - 2, services, hours: [1], songs: [{ title: 'A', plays: 1 }] }])
  await initStats()
  const result = listeningReport(useListening.getState().days, 7, day)
  expect(result).toMatchObject({ plays: 9, seconds: 600, longest: 3, bestHour: null, songs: [], artists: [] })
  expect(shareText(result, true)).not.toContain('№ 1')
})

test('weekly report compares adjacent windows, respects gaps and skips future plays', () => {
  const song = { artist: 'А', title: 'Б' }
  for (const [offset, seconds] of [[-1, 200], [0, 60], [2, 70], [3, 80], [6, 90], [7, 200], [14, 250]]) {
    recordListening('vk', seconds, true, 100 - offset, song, 0)
  }
  const r = listeningReport(useListening.getState().days, 7, 100)
  expect(r).toMatchObject({ seconds: 300, activeDays: 4, plays: 4, delta: 50, longest: 2,
    bestHour: 0, peak: { day: 94, seconds: 90 } })
  expect(r.buckets.map((b) => b.seconds)).toEqual([90, 0, 0, 80, 70, 0, 60])
})

test('year buckets cover partial calendar months and leap day without double-counting', () => {
  const today = localDay(new Date(2024, 2, 12))
  const days = Array.from({ length: 366 }, (_, i) => ({ day: today - i, services: { vk: { seconds: 60, plays: 1 } } }))
  const r = listeningReport(days, 365, today)
  expect(r.range).toMatch(/2023 — .*2024$/)
  expect(r.buckets).toHaveLength(13)
  expect(r.buckets[11].plays).toBe(29)
  expect(r.buckets[12].plays).toBe(12)
  expect(r.buckets.reduce((n, b) => n + b.seconds, 0)).toBe(365 * 60)
  expect(r.longest).toBe(365)
  expect(r.delta).toBeNull()
})

test('rankings group case and spacing, keep namesakes separate and respect the export switch', () => {
  const songs = [
    { title: 'Свет', artist: 'Тихий город', plays: 3 },
    { title: ' свет  ', artist: 'Тихий   ГОРОД', plays: 2 },
    { title: 'Свет', artist: 'Театр', plays: 4 },
    { title: 'Снег', artist: 'Театр', plays: 3 },
    ...Array.from({ length: 6 }, (_, i) => ({ artist: 'Группа ' + i, title: 'Песня', plays: 1 })),
  ]
  const r = listeningReport([{ day: 30, services: { sc: { seconds: 6000, plays: 18 } }, songs }], 30, 30)
  expect(r).toMatchObject({ distinctSongs: 9, distinctArtists: 8, bestHour: null, delta: null })
  expect(r.songs).toHaveLength(5)
  expect(r.artists).toHaveLength(5)
  expect(r.songs[0]).toEqual({ title: 'Свет', artist: 'Тихий город', plays: 5 })
  expect(r.artists[0]).toEqual({ artist: 'Театр', plays: 7 })
  expect(songs[0].plays).toBe(3)
  expect(shareText(r, true)).toContain('Тихий город — Свет')
  expect(shareText(r, true)).toContain('Театр')
  expect(shareText(r, false)).not.toMatch(/Тихий|Свет|Театр/)
})
