import { describe, expect, test, vi } from 'vitest'
import type { Track } from '../vk/models'
import { buildForYouWave, pickSeedTracks, waveSubtitle } from './forYou'

function makeScTrack(id: number, artist: string, playable = true): Track {
  return {
    id,
    ownerId: 100 + id,
    key: `sc_${id}`,
    service: 'sc',
    artist,
    title: `Track ${id}`,
    duration: 180,
    playable,
    explicit: false,
    artists: [{ name: artist }],
    hasLyrics: false,
    liked: false,
    urlFetchedAt: 0,
  }
}

describe('SoundCloud For You wave', () => {
  test('pickSeedTracks prefers diverse artists and avoids previously used seeds on refresh', () => {
    const pool = [
      makeScTrack(1, 'Artist A'),
      makeScTrack(2, 'Artist A'),
      makeScTrack(3, 'Artist B'),
      makeScTrack(4, 'Artist C'),
      makeScTrack(5, 'Artist D'),
      makeScTrack(6, 'Artist E'),
    ]
    const first = pickSeedTracks(pool, { count: 3, roll: 1 })
    expect(first).toHaveLength(3)
    expect(new Set(first.map((t) => t.artist)).size).toBe(3)

    const avoid = new Set(first.map((t) => t.id))
    const second = pickSeedTracks(pool, { count: 3, roll: 2, avoidIds: avoid })
    expect(second).toHaveLength(3)
    // All non-avoided seeds from remaining artists should be preferred before reusing old ones.
    const reused = second.filter((t) => avoid.has(t.id))
    expect(reused.length).toBeLessThanOrEqual(1)
  })

  test('buildForYouWave interleaves related tracks, dedupes, excludes seeds, and caps per-artist repetition', async () => {
    const seeds = [makeScTrack(1, 'Seed A'), makeScTrack(2, 'Seed B')]
    const fetchRelated = vi.fn(async (id: number) => {
      if (id === 1) {
        return [
          makeScTrack(1, 'Seed A'), // seed itself — must be excluded
          makeScTrack(10, 'Alpha'),
          makeScTrack(11, 'Alpha'),
          makeScTrack(12, 'Alpha'), // 3rd by Alpha — pushed after diverse picks
          makeScTrack(13, 'Beta'),
        ]
      }
      return [
        makeScTrack(10, 'Alpha'), // duplicate from seed 1
        makeScTrack(20, 'Gamma'),
        makeScTrack(21, 'Delta', false), // unplayable — excluded
      ]
    })

    const wave = await buildForYouWave({
      candidates: seeds,
      fetchRelated,
      roll: 7,
      limit: 10,
    })

    expect(wave.seeds).toHaveLength(2)
    expect(wave.tracks.map((t) => t.id)).not.toContain(1)
    expect(wave.tracks.map((t) => t.id)).not.toContain(21)
    expect(new Set(wave.tracks.map((t) => t.key)).size).toBe(wave.tracks.length)
    // First 4 tracks should never contain 3 tracks from Alpha while Beta/Gamma exist.
    const firstFourAlphas = wave.tracks.slice(0, 4).filter((t) => t.artist === 'Alpha')
    expect(firstFourAlphas.length).toBeLessThanOrEqual(2)
  })

  test('buildForYouWave tolerates partial seed failures and empty pools', async () => {
    const empty = await buildForYouWave({
      candidates: [],
      fetchRelated: async () => [],
      roll: 1,
    })
    expect(empty.tracks).toEqual([])
    expect(empty.seeds).toEqual([])

    const seeds = [makeScTrack(1, 'Good'), makeScTrack(2, 'Fails')]
    const wave = await buildForYouWave({
      candidates: seeds,
      fetchRelated: async (id) => {
        if (id === 2) throw new Error('network')
        return [makeScTrack(99, 'Fresh')]
      },
      roll: 3,
    })
    expect(wave.tracks.map((t) => t.id)).toEqual([99])
    expect(waveSubtitle(wave.seeds, wave.tracks.length)).toContain('Good')
  })
})
