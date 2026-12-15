import { expect, test, vi } from 'vitest'
import { mergeSearchResults } from './search'
import { searchKeys, searchService } from './serviceSearch'

vi.mock('../vk/api', () => ({ searchTracks: vi.fn(async (q: string) => ({ items: [{ key: 'vk', title: q }] })) }))
vi.mock('../sc/api', () => ({ search: vi.fn(async (q: string) => ({ tracks: [{ key: 'sc', title: q }] })) }))
vi.mock('../spotify/api', () => ({ search: vi.fn(async (q: string) => ({ tracks: [{ key: 'sp', title: q }] })) }))
vi.mock('../youtube/api', () => ({ searchYouTube: vi.fn(async (q: string) => ({ videos: [{ key: 'yt', title: q }] })) }))

test('uses the cache namespaces cleared by each account on sign-out', () => {
  expect(searchKeys.sc).toMatch(/^sc-/)
  expect(searchKeys.spotify).toMatch(/^sp-/)
  expect(searchKeys.youtube).toMatch(/^yt-/)
  expect(searchKeys.vk).not.toMatch(/^(sc|sp|yt)-/)
})

test('collects music and video results from all four services and tolerates a failed provider', async () => {
  const sources = Object.values(searchService)
  const results = await Promise.all(sources.map((search) => search('Музыка')))
  expect(mergeSearchResults(results).map((t) => t.key)).toEqual(['vk', 'sc', 'sp', 'yt'])
  expect(results.every(([t]) => t.title === 'Музыка')).toBe(true)
  const spotify = await import('../spotify/api')
  vi.mocked(spotify.search).mockRejectedValueOnce(new Error('offline'))
  const settled = await Promise.allSettled(sources.map((search) => search('Mix')))
  expect(settled.map((x) => x.status)).toEqual(['fulfilled', 'fulfilled', 'rejected', 'fulfilled'])
  expect(mergeSearchResults(settled.map((x) => x.status === 'fulfilled' ? x.value : [])).map((t) => t.key))
    .toEqual(['vk', 'sc', 'yt'])
  expect((await searchService.spotify('Mix'))[0].key).toBe('sp')
})
