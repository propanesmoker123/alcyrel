import { describe, expect, test, vi } from 'vitest'
import type { QueueState } from '../player/queue'
import { createQueue } from '../player/queue'
import type { Track } from '../vk/models'

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  active: false,
}))

vi.mock('../lib/tauri', async (orig) => {
  const actual = await orig<typeof import('../lib/tauri')>()
  return {
    ...actual,
    isTauri: () => tauriMocks.active,
    invoke: tauriMocks.invoke,
  }
})

import { getHome } from './api'
import {
  assembleTastePool,
  buildDiscoveryWave,
  filterDiscoveryReplenishment,
  pickDiverseSeeds,
  pickNextSpotifySeed,
  spaceByArtist,
  spotifyMixSubtitle,
  trackFingerprint,
} from './mix'

let seq = 1
function spIdOf(n: number): string {
  return String(n).padStart(22, 'A')
}
function spArtistId(n: number): string {
  return `ART${String(n).padStart(19, '0')}`
}

function spTrack(
  n: number,
  artist: string,
  title = `Song ${n}`,
  patch: Partial<Track> = {},
): Track {
  const id = patch.spotifyId ?? spIdOf(n)
  return {
    service: 'spotify',
    spotifyId: id,
    id: n,
    ownerId: 0,
    key: `sp_${id}`,
    artist,
    title,
    duration: 190,
    url: `spotify:track:${id}`,
    urlFetchedAt: Date.now(),
    cover: { s: `https://i.scdn.co/s/${n}`, m: `https://i.scdn.co/m/${n}`, l: `https://i.scdn.co/l/${n}` },
    explicit: false,
    artists: [{ id: spArtistId(n), name: artist }],
    playable: true,
    hasLyrics: false,
    liked: false,
    ...patch,
  }
}

function vkTrack(artist: string, title: string): Track {
  const id = seq++
  return {
    service: 'vk',
    id,
    ownerId: 1,
    key: `1_${id}`,
    artist,
    title,
    duration: 200,
    url: `https://vk.cdn/${id}`,
    urlFetchedAt: Date.now(),
    explicit: false,
    artists: [{ name: artist }],
    playable: true,
    hasLyrics: false,
    liked: false,
  }
}

describe('spotify/mix — taste pool & seed selection', () => {
  test('assembles playable Spotify taste pool from likes, recents, and local history, falling back to home only when empty', () => {
    const liked = spTrack(1, 'Daft Punk', 'Voyager', { liked: true })
    const recent = spTrack(2, 'Justice', 'Genesis')
    const histSp = spTrack(3, 'Kavinsky', 'Nightcall')
    const histVk = vkTrack('Zemfira', 'Искала')
    const unplayable = spTrack(4, 'Ghost', 'Missing', { playable: false })
    const home = [spTrack(5, 'Home Artist', 'Home Track')]

    const pool = assembleTastePool({
      likes: [liked, unplayable],
      recent: [recent],
      history: [histVk, histSp, recent], // duplicate recent + VK track
      homeFallback: home,
    })

    expect(pool.recentTaste.map((t) => t.spotifyId)).toEqual([recent.spotifyId, histSp.spotifyId])
    expect(pool.likedTaste.map((t) => t.spotifyId)).toEqual([liked.spotifyId])
    expect(pool.seedPool).toEqual([
      `spotify:track:${recent.spotifyId}`,
      `spotify:track:${liked.spotifyId}`,
      `spotify:track:${histSp.spotifyId}`,
    ])
    // Home fallback is NOT used when user already has taste data
    expect(pool.fallbackTaste).toEqual([])

    // Brand-new account with empty likes/recents/history falls back to home tracks
    const coldPool = assembleTastePool({
      likes: [],
      recent: [],
      history: [histVk],
      homeFallback: home,
    })
    expect(coldPool.fallbackTaste.map((t) => t.spotifyId)).toEqual([home[0]!.spotifyId])
    expect(coldPool.seedPool).toEqual([`spotify:track:${home[0]!.spotifyId}`])
  })

  test('picks up to 3 diverse seeds across distinct artists, mixing recent & liked and rotating away from avoidSeedIds', () => {
    const recent = [
      spTrack(10, 'Artist A', 'R1'),
      spTrack(11, 'Artist A', 'R2'),
      spTrack(12, 'Artist B', 'R3'),
    ]
    const liked = [
      spTrack(13, 'Artist C', 'L1', { liked: true }),
      spTrack(14, 'Artist D', 'L2', { liked: true }),
    ]

    const first = pickDiverseSeeds(recent, liked, [], { count: 3, roll: 1 })
    expect(first).toHaveLength(3)
    expect(new Set(first.map((t) => t.artist)).size).toBe(3)
    // Includes at least one recent and one liked seed
    expect(first.some((t) => recent.includes(t))).toBe(true)
    expect(first.some((t) => liked.includes(t))).toBe(true)

    const avoid = new Set(first.map((t) => t.spotifyId!))
    const rotated = pickDiverseSeeds(recent, liked, [], { count: 3, roll: 2, avoidSeedIds: avoid })
    expect(rotated).toHaveLength(3)
    // Fresh seeds not in avoidSeedIds come first
    expect(rotated.some((t) => !avoid.has(t.spotifyId!))).toBe(true)
  })
})

describe('spotify/mix — novelty filtering, artist spacing & related-artist boost', () => {
  test('produces 100% brand-new tracks by excluding liked IDs, recent Spotify tracks, and cross-service VK/SC history fingerprints', async () => {
    const liked1 = spTrack(101, 'Seed A', 'Liked Hit', { liked: true })
    const liked2 = spTrack(102, 'Seed B', 'Another Liked', { liked: true })
    const recent1 = spTrack(103, 'Seed C', 'Just Played')

    // Track already heard on VK (same artist::title, completely different service/id)
    const heardOnVk = vkTrack('Tame Impala', 'Borderline')
    // Different Spotify release (different spotifyId) of a liked song
    const altReleaseOfLiked = spTrack(999, 'Seed A', 'Liked Hit')
    const sameAsVkOnSpotify = spTrack(998, 'Tame Impala', 'Borderline')

    const freshPool = Array.from({ length: 24 }, (_, i) =>
      spTrack(200 + i, `New Artist ${(i % 12) + 1}`, `Brand New ${i + 1}`),
    )

    const fetchTrackRadio = vi.fn(async () => [
      liked1,
      recent1,
      altReleaseOfLiked,
      sameAsVkOnSpotify,
      ...freshPool,
    ])
    const fetchArtistRelated = vi.fn(async () => [])
    const fetchArtist = vi.fn(async () => ({ tracks: [] }))

    const wave = await buildDiscoveryWave({
      likes: [liked1, liked2],
      recent: [recent1],
      history: [heardOnVk],
      roll: 7,
      fetchTrackRadio,
      fetchArtistRelated,
      fetchArtist,
    })

    expect(wave.tracks.length).toBeGreaterThanOrEqual(18)
    // Never includes liked IDs, recent tracks, alt releases of liked tracks, or VK-heard songs
    const keys = new Set(wave.tracks.map((t) => t.key))
    const fps = new Set(wave.tracks.map((t) => trackFingerprint(t)))
    expect(keys.has(liked1.key)).toBe(false)
    expect(keys.has(recent1.key)).toBe(false)
    expect(keys.has(altReleaseOfLiked.key)).toBe(false)
    expect(keys.has(sameAsVkOnSpotify.key)).toBe(false)
    expect(fps.has(trackFingerprint(heardOnVk))).toBe(false)
    expect(fps.has(trackFingerprint(liked1))).toBe(false)

    // Had >= 18 brand-new tracks from radio, so related-artist fallback was NOT needed
    expect(fetchArtistRelated).not.toHaveBeenCalled()
    expect(fetchArtist).not.toHaveBeenCalled()
    expect(wave.subtitle).toMatch(/^Новые треки по мотивам /)
  })

  test('triggers related-artist fallback when track radios yield fewer than 18 genuinely new tracks', async () => {
    const seedA = spTrack(301, 'Artist One', 'Seed Track 1', {
      liked: true,
      artists: [{ id: spArtistId(1), name: 'Artist One' }],
    })
    const seedB = spTrack(302, 'Artist Two', 'Seed Track 2', {
      artists: [{ id: spArtistId(2), name: 'Artist Two' }],
    })
    const knownLikes = [
      seedA,
      ...Array.from({ length: 10 }, (_, i) => spTrack(310 + i, `Old ${i}`, `Known ${i}`, { liked: true })),
    ]

    // Track radio returns mostly already-liked tracks + only 4 new ones (< 18)
    const radioOnlyNew = Array.from({ length: 4 }, (_, i) => spTrack(350 + i, `RadioNew ${i}`, `RN ${i}`))
    const fetchTrackRadio = vi.fn(async () => [...knownLikes.slice(1, 8), ...radioOnlyNew])

    const relArtist1 = { id: spArtistId(50), name: 'Related One' }
    const relArtist2 = { id: spArtistId(51), name: 'Related Two' }
    const fetchArtistRelated = vi.fn(async () => [relArtist1, relArtist2])
    const fetchArtist = vi.fn(async (id: string) => ({
      tracks: Array.from({ length: 8 }, (_, i) =>
        spTrack(
          (id === relArtist1.id ? 400 : 420) + i,
          id === relArtist1.id ? `RelArtA ${i % 4}` : `RelArtB ${i % 4}`,
          `Discovery ${id.slice(-2)}-${i}`,
        ),
      ),
    }))

    const wave = await buildDiscoveryWave({
      likes: knownLikes,
      recent: [seedB],
      history: [],
      roll: 3,
      fetchTrackRadio,
      fetchArtistRelated,
      fetchArtist,
    })

    expect(fetchArtistRelated).toHaveBeenCalled()
    expect(fetchArtist).toHaveBeenCalled()
    expect(wave.tracks.length).toBeGreaterThanOrEqual(15)
    // Related-artist tracks folded in and known liked songs excluded
    const likedIds = new Set(knownLikes.map((t) => t.spotifyId))
    const newCount = wave.tracks.filter((t) => !likedIds.has(t.spotifyId)).length
    expect(newCount / wave.tracks.length).toBeGreaterThanOrEqual(0.85)
  })

  test('enforces at most 2 tracks per artist and prevents back-to-back tracks by the same artist', () => {
    const raw = [
      spTrack(501, 'Alpha', 'A1'),
      spTrack(502, 'Alpha', 'A2'),
      spTrack(503, 'Alpha', 'A3'),
      spTrack(504, 'Alpha', 'A4'),
      spTrack(505, 'Beta', 'B1'),
      spTrack(506, 'Beta', 'B2'),
      spTrack(507, 'Gamma', 'G1'),
      spTrack(508, 'Delta', 'D1'),
    ]

    const spaced = spaceByArtist(raw, { maxPerArtist: 2 })
    const counts = new Map<string, number>()
    for (let i = 0; i < spaced.length; i++) {
      const a = spaced[i]!.artist
      counts.set(a, (counts.get(a) ?? 0) + 1)
      if (i > 0) {
        expect(spaced[i]!.artist).not.toBe(spaced[i - 1]!.artist)
      }
    }
    expect(counts.get('Alpha')).toBe(2)
    expect(counts.get('Beta')).toBe(2)
    expect(spaced).toHaveLength(6)
  })

  test('generates Russian subtitle from up to 3 distinct seed artists or generic fallback', () => {
    expect(
      spotifyMixSubtitle([
        spTrack(1, 'Daft Punk', 'T1'),
        spTrack(2, 'Justice', 'T2'),
        spTrack(3, 'Daft Punk', 'T3'),
        spTrack(4, 'Kavinsky', 'T4'),
        spTrack(5, 'M83', 'T5'),
      ]),
    ).toBe('Новые треки по мотивам Daft Punk, Justice, Kavinsky')
    expect(spotifyMixSubtitle([])).toBe('Новые треки по вашим вкусам')
  })
})

describe('spotify/mix — infinite replenishment helpers', () => {
  test('pickNextSpotifySeed rotates through seedPool first, then unused nearby queue tracks from distinct artists', () => {
    const t1 = spTrack(601, 'Artist 1', 'T1')
    const t2 = spTrack(602, 'Artist 1', 'T2')
    const t3 = spTrack(603, 'Artist 2', 'T3')
    const t4 = spTrack(604, 'Artist 3', 'T4')
    const q: QueueState<Track> = createQueue([t1, t2, t3, t4], 1, false, 'off')

    const poolUri = `spotify:track:${spIdOf(700)}`
    const used = [`spotify:track:${t1.spotifyId}`]

    // 1. Prefers unused URI from seedPool
    expect(
      pickNextSpotifySeed({ seedPool: [used[0]!, poolUri], usedSeeds: used }, q),
    ).toBe(poolUri)

    // 2. Once seedPool exhausted, falls back to queue preferring an artist NOT yet used (Artist 2 over Artist 1's t2!)
    expect(
      pickNextSpotifySeed({ seedPool: [used[0]!], usedSeeds: used }, q),
    ).toBe(`spotify:track:${t3.spotifyId}`)

    // 3. Respects extraExclude for backup attempts in the same replenishment cycle
    expect(
      pickNextSpotifySeed(
        { seedPool: [used[0]!], usedSeeds: used },
        q,
        new Set([`spotify:track:${t3.spotifyId}`]),
      ),
    ).toBe(`spotify:track:${t4.spotifyId}`)
  })

  test('filterDiscoveryReplenishment excludes existing queue, history fingerprints, likes, and avoids back-to-back with queue tail', () => {
    const tail = spTrack(701, 'SameArtist', 'Queue Tail')
    const vkHeard = vkTrack('KnownBand', 'Old Song')
    const incoming = [
      spTrack(702, 'SameArtist', 'Next Same Artist'),
      spTrack(703, 'KnownBand', 'Old Song'),
      spTrack(704, 'FreshOne', 'Fresh 1'),
      spTrack(705, 'FreshTwo', 'Fresh 2'),
      tail, // duplicate of existing queue track
    ]

    const { novel, combined } = filterDiscoveryReplenishment(incoming, {
      queueItems: [tail],
      history: [vkHeard],
      likes: [],
      lastQueuedTrack: tail,
    })

    expect(novel.map((t) => t.spotifyId)).not.toContain(tail.spotifyId)
    expect(novel.map((t) => t.spotifyId)).not.toContain(spIdOf(703))
    // Does not start immediately with tail's artist when other fresh artists exist
    expect(combined[0]?.artist).not.toBe('SameArtist')
    expect(combined.map((t) => t.spotifyId)).toContain(spIdOf(702))
  })

  test('falls back to non-recent familiar tracks only when discovery yields fewer than 15 new tracks, and skips avoidTrackKeys', async () => {
    const seed1 = spTrack(801, 'Seed Artist 1', 'Seed 1', { liked: true })
    const seed2 = spTrack(806, 'Seed Artist 2', 'Seed 2', { liked: true })
    const seed3 = spTrack(807, 'Seed Artist 3', 'Seed 3')
    const recentPlayed = spTrack(802, 'Recent Artist', 'Just Heard')
    const oldLiked1 = spTrack(803, 'Old Liked A', 'Classic A', { liked: true })
    const oldLiked2 = spTrack(804, 'Old Liked B', 'Classic B', { liked: true })
    const shownBefore = spTrack(805, 'Shown Artist', 'Earlier Wave')
    const freshList = Array.from({ length: 6 }, (_, i) =>
      spTrack(810 + i, `Brand New ${i}`, `Track ${i}`),
    )

    const wave = await buildDiscoveryWave({
      likes: [seed1, seed2, oldLiked1, oldLiked2],
      recent: [seed3, recentPlayed],
      history: [],
      roll: 5,
      avoidSeedIds: new Set([oldLiked1.spotifyId!, oldLiked2.spotifyId!, recentPlayed.spotifyId!]),
      avoidTrackKeys: new Set([shownBefore.key]),
      limit: 12,
      fetchTrackRadio: async () => [recentPlayed, shownBefore, oldLiked1, oldLiked2, ...freshList],
    })

    const ids = wave.tracks.map((t) => t.spotifyId)
    // All 6 brand-new tracks come first before any familiar fallback
    const firstFamiliarIdx = ids.findIndex((id) => id === oldLiked1.spotifyId || id === oldLiked2.spotifyId)
    expect(firstFamiliarIdx).toBeGreaterThanOrEqual(6)
    // Non-recent liked tracks are used to fill past the sparse 6-track discovery pool
    expect(ids).toContain(oldLiked1.spotifyId)
    expect(ids).toContain(oldLiked2.spotifyId)
    // Recently played track is NOT replayed when non-recent candidates already exist
    expect(ids).not.toContain(recentPlayed.spotifyId)
  })

  test('caps familiar top-up at 15 total tracks so 10 new tracks are not drowned by 20 familiar likes, and triggers related boost when 20 radio hits come from only 3 artists', async () => {
    const seed = spTrack(901, 'Seed Artist', 'Seed', {
      liked: true,
      artists: [{ id: spArtistId(91), name: 'Seed Artist' }],
    })
    const twentyLikes = Array.from({ length: 20 }, (_, i) =>
      spTrack(910 + i, `OldLiked ${i}`, `Classic ${i}`, { liked: true }),
    )
    // 20 novel tracks from ONLY 3 artists -> after maxPerArtist=2, only 6 tracks survive (< 18 -> must boost!)
    const concentrated = Array.from({ length: 20 }, (_, i) =>
      spTrack(940 + i, `SameArt ${i % 3}`, `Concentrated ${i}`),
    )
    const fetchArtistRelated = vi.fn(async () => [{ id: spArtistId(99), name: 'Boosted' }])
    const fetchArtist = vi.fn(async () => ({
      tracks: [
        spTrack(970, 'Boosted 1', 'B1'),
        spTrack(971, 'Boosted 2', 'B2'),
        spTrack(972, 'Boosted 3', 'B3'),
        spTrack(973, 'Boosted 4', 'B4'),
      ],
    }))

    const wave = await buildDiscoveryWave({
      likes: [seed, ...twentyLikes],
      recent: [],
      history: [],
      roll: 9,
      avoidSeedIds: new Set(twentyLikes.map((t) => t.spotifyId!)),
      limit: 30,
      fetchTrackRadio: async () => [...concentrated, ...twentyLikes],
      fetchArtistRelated,
      fetchArtist,
    })

    // Related-artist boost fired because artist-capped novel count was 6 (< 18), not raw 20
    expect(fetchArtistRelated).toHaveBeenCalled()
    expect(fetchArtist).toHaveBeenCalledTimes(1)
    // 6 (from 3 artists) + 4 (boosted) = 10 novel tracks -> topped up ONLY to 15 (5 familiar), NOT 30 (20 familiar)!
    expect(wave.tracks).toHaveLength(15)
    const likedIds = new Set(twentyLikes.map((t) => t.spotifyId!))
    const novelCount = wave.tracks.filter((t) => !likedIds.has(t.spotifyId!)).length
    expect(novelCount).toBe(10)
  })

  test('pickNextSpotifySeed rotates away from legacy source.seed without usedSeeds, and filterDiscoveryReplenishment has a last-resort non-queue fallback', () => {
    const t1 = spTrack(981, 'Artist 1', 'S1')
    const t2 = spTrack(982, 'Artist 2', 'S2')
    const q = createQueue([t1, t2], 0, false, 'off')

    // Legacy single-seed session (`usedSeeds` absent) must rotate to t2 instead of repeating t1!
    expect(pickNextSpotifySeed({ seed: `spotify:track:${t1.spotifyId}` }, q)).toBe(
      `spotify:track:${t2.spotifyId}`,
    )

    // Single-track queue with no other track falls back to legacy seed once
    const q1 = createQueue([t1], 0, false, 'off')
    expect(pickNextSpotifySeed({ seed: `spotify:track:${t1.spotifyId}` }, q1)).toBe(
      `spotify:track:${t1.spotifyId}`,
    )

    // When all non-queue incoming tracks are already in local history, combined still returns non-queue fallback
    const heardTrack = spTrack(983, 'Old Band', 'Old Hit')
    const res = filterDiscoveryReplenishment([t1, heardTrack], {
      queueItems: [t1],
      history: [heardTrack],
      likes: [],
      lastQueuedTrack: t1,
    })
    expect(res.novel).toEqual([])
    expect(res.familiar).toEqual([])
    expect(res.combined.map((t) => t.spotifyId)).toEqual([heardTrack.spotifyId])
  })
})

describe('spotify/api — getHome(fresh)', () => {
  test('requests /home by default and /home?fresh=1 only when fresh === true', async () => {
    tauriMocks.active = true
    tauriMocks.invoke.mockReset().mockImplementation(async (_cmd: string, args: { request?: { path?: string } }) => {
      const path = args?.request?.path ?? ''
      if (path.startsWith('/home')) return { greeting: 'Добрый вечер', sections: [] }
      return { items: [] }
    })
    try {
      await getHome()
      const defaultPaths = tauriMocks.invoke.mock.calls.map((c) => (c[1] as { request?: { path?: string } })?.request?.path)
      expect(defaultPaths).toContain('/home')
      expect(defaultPaths).not.toContain('/home?fresh=1')

      tauriMocks.invoke.mockClear()
      await getHome(true)
      const freshPaths = tauriMocks.invoke.mock.calls.map((c) => (c[1] as { request?: { path?: string } })?.request?.path)
      expect(freshPaths).toContain('/home?fresh=1')

      // Passing a non-boolean object (like React Query's QueryFunctionContext) must NOT trigger fresh=1
      tauriMocks.invoke.mockClear()
      await getHome({ queryKey: ['sp-home'] } as unknown as boolean)
      const objPaths = tauriMocks.invoke.mock.calls.map((c) => (c[1] as { request?: { path?: string } })?.request?.path)
      expect(objPaths).toContain('/home')
      expect(objPaths).not.toContain('/home?fresh=1')
    } finally {
      tauriMocks.active = false
    }
  })
})
