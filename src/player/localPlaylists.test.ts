import { beforeEach, expect, test, vi } from 'vitest'
import type { Track } from '../vk/models'
import { readJSON, writeJSON } from '../lib/persist'
import { loadLocalPlaylists, removePlaylist, savePlaylist, useLocalPlaylists } from './localPlaylists'
import { unpackTracks } from './savedQueue'

vi.mock('../lib/persist', () => ({ readJSON: vi.fn(), writeJSON: vi.fn() }))

const a = { id: 1, key: '1_1', url: 'blob:demo', urlFetchedAt: 123, cover: { s: 's', m: 'm', l: 'l' } } as Track
const b = { id: 2, key: 'sp2', service: 'spotify', url: 'spotify:track:2' } as Track

beforeEach(() => {
  vi.resetAllMocks()
  useLocalPlaylists.setState({ lists: null, error: false })
  vi.mocked(readJSON).mockResolvedValue(null)
})

test('keeps duplicates, artwork and service identifiers across saves and reloads', async () => {
  const [first, second] = await Promise.all([savePlaylist(' Mix ', [b, a, b, a]), savePlaylist('Two', [b])])
  expect(first.title).toBe('Mix')
  expect(first.artwork).toHaveLength(1)
  expect(readJSON).toHaveBeenCalledTimes(1)
  const stored = JSON.parse(JSON.stringify(vi.mocked(writeJSON).mock.calls[1][1]))
  useLocalPlaylists.setState({ lists: null })
  vi.mocked(readJSON).mockResolvedValue(stored)
  const lists = await loadLocalPlaylists()
  expect(lists.map((p) => p.id)).toEqual([second.id, first.id])
  const restored = unpackTracks(lists[1])
  expect(restored.map((t) => t.key)).toEqual([b.key, a.key, b.key, a.key])
  expect(restored[1].url).toBeUndefined()
  expect(restored[1].cover).toEqual(a.cover)
  expect(restored[0].url).toBe(b.url)
  expect(a.url).toBe('blob:demo')
  await removePlaylist(first.id)
  expect(useLocalPlaylists.getState().lists).toEqual([second])
})

test('failed reads or writes leave previous lists intact and allow retry', async () => {
  vi.mocked(readJSON).mockResolvedValueOnce([{}])
  await expect(savePlaylist('Mix', [a])).rejects.toThrow()
  expect(writeJSON).not.toHaveBeenCalled()
  vi.mocked(writeJSON).mockRejectedValueOnce(new Error('disk full'))
  await expect(savePlaylist('Mix', [a])).rejects.toThrow('disk full')
  expect(useLocalPlaylists.getState().lists).toEqual([])
  await savePlaylist('Mix', [a])
  expect(useLocalPlaylists.getState().lists).toHaveLength(1)
})
