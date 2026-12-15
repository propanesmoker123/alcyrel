import { describe, expect, test } from 'vitest'
import type { Track } from '../vk/models'
import { createQueue, current, insertNext, setShuffle } from './queue'
import { packTracks, restoreQueue } from './savedQueue'

const cover = { s: 'small', m: 'medium', l: 'large' }
const track = (id: number): Track => ({
  id, ownerId: 1, key: '1_' + id, title: 'Track ' + id, artist: 'A', artists: [{ name: 'A' }],
  duration: 100, urlFetchedAt: 0, playable: true, explicit: false, hasLyrics: false, liked: false, cover,
})

describe('saved queue', () => {
  test('preserves play order, selection, duplicates and the original order of a long playlist', () => {
    const items = Array.from({ length: 1500 }, (_, i) => track(i))
    const q = insertNext(setShuffle(createQueue(items, 500, false, 'all'), true), [items[500]])
    const data = { ...packTracks(q.items), pos: 1, order: q.order, repeat: q.repeat, shuffle: q.shuffle }
    expect(data.artwork).toHaveLength(1)
    const restored = restoreQueue(JSON.parse(JSON.stringify(data)))!
    expect(restored).toEqual({ ...q, pos: 1 })
    expect(current(restored)).toEqual(items[500])
    const original = setShuffle(restored, false)
    expect(original.items.slice(0, 1500)).toEqual(items)
    expect(original.pos).toBe(1500)
  })

  test('accepts old snapshots and falls back on invalid permutations', () => {
    const legacy = { tracks: [track(1), track(2)], pos: 1, shuffle: false, repeat: 'off' as const }
    expect(current(restoreQueue(legacy)!)).toEqual(track(2))
    for (const order of [[0, 0], [1], [1, 2], [-1, 0], [0.5, 1]]) {
      expect(restoreQueue({ ...legacy, order })?.order).toEqual([0, 1])
    }
    expect(restoreQueue({ ...legacy, tracks: [] })).toBeNull()
  })
})
