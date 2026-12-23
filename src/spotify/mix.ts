import type { InfiniteData, QueryClient } from '@tanstack/react-query'
import { queryClient as defaultQueryClient } from '../app/queryClient'
import type { QueueState } from '../player/queue'
import type { Playlist, Track } from '../vk/models'
import { spKeys } from './queries'

const VALID_SPOTIFY_ID = /^[A-Za-z0-9]{22}$/
const MAX_SEED_POOL = 60
const MAX_USED_SEEDS = 60
const NOVEL_BOOST_THRESHOLD = 18
const NOVEL_FALLBACK_THRESHOLD = 15

export interface SpotifyMixWave {
  tracks: Track[]
  seeds: Track[]
  seedPool: string[]
  usedSeedUris: string[]
  subtitle: string
}

export interface SpotifyTastePool {
  recentTaste: Track[]
  likedTaste: Track[]
  fallbackTaste: Track[]
  seedPool: string[]
}

function normText(s: string): string {
  return s
    .normalize('NFC')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function trackFingerprint(track: Pick<Track, 'artist' | 'title'>): string | null {
  const artist = normText(track.artist ?? '')
  const title = normText(track.title ?? '')
  if (!artist || !title) return null
  return `${artist}::${title}`
}

export function primaryArtistKey(track: Pick<Track, 'artist' | 'artists'>): string {
  const first = track.artists?.[0]?.name?.trim()
  return normText(first || track.artist || '')
}

export function spotifyTrackUri(track: Pick<Track, 'spotifyId' | 'url'> | null | undefined): string | null {
  if (!track) return null
  if (typeof track.spotifyId === 'string' && VALID_SPOTIFY_ID.test(track.spotifyId)) {
    return `spotify:track:${track.spotifyId}`
  }
  if (typeof track.url === 'string' && /^spotify:track:[A-Za-z0-9]{22}$/.test(track.url)) {
    return track.url
  }
  return null
}

function spotifyIdFromTrack(track: Pick<Track, 'spotifyId' | 'url'> | null | undefined): string | null {
  const uri = spotifyTrackUri(track)
  return uri ? uri.slice('spotify:track:'.length) : null
}

function isPlayableSpotify(t: Track | null | undefined): t is Track {
  return Boolean(t && t.service === 'spotify' && t.playable && spotifyIdFromTrack(t))
}

/** Deterministic PRNG (Mulberry32) so a given roll produces a stable, varied shuffle. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function shuffled<T>(list: readonly T[], rng: () => number): T[] {
  const out = [...list]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }
  return out
}

function interleaveArrays<T>(a: readonly T[], b: readonly T[]): T[] {
  const out: T[] = []
  const max = Math.max(a.length, b.length)
  for (let i = 0; i < max; i++) {
    if (i < a.length) out.push(a[i]!)
    if (i < b.length) out.push(b[i]!)
  }
  return out
}

function uniqueBySpotifyId(tracks: readonly Track[]): Track[] {
  const seen = new Set<string>()
  const out: Track[] = []
  for (const t of tracks) {
    if (!isPlayableSpotify(t)) continue
    const id = spotifyIdFromTrack(t)!
    if (seen.has(id)) continue
    seen.add(id)
    out.push(t)
  }
  return out
}

/**
 * Collects all cached Spotify liked tracks from TanStack Query (`spKeys.likes()` infinite pages
 * and `['sp-search-likes']`) without triggering network requests.
 */
export function readCachedSpotifyLikes(qc: QueryClient = defaultQueryClient): Track[] {
  const out: Track[] = []
  const seen = new Set<string>()
  const add = (items: readonly Track[] | undefined) => {
    if (!Array.isArray(items)) return
    for (const t of items) {
      if (!t || seen.has(t.key)) continue
      seen.add(t.key)
      out.push(t)
    }
  }
  const paged = qc.getQueryData<InfiniteData<{ items: Track[] }>>(spKeys.likes())
  if (paged?.pages) {
    for (const page of paged.pages) add(page?.items)
  }
  const searchLikes = qc.getQueryData<{ items?: Track[] }>(['sp-search-likes'])
  add(searchLikes?.items)
  return out
}

/**
 * Assembles the listener's playable Spotify taste pool from likes, recently played, and local
 * Spotify history, falling back to Spotify Home tracks only when the user has no personal taste yet.
 */
export function assembleTastePool(sources: {
  likes?: readonly Track[]
  recent?: readonly Track[]
  history?: readonly Track[]
  homeFallback?: readonly Track[]
}): SpotifyTastePool {
  const recentTaste = uniqueBySpotifyId([...(sources.recent ?? []), ...(sources.history ?? [])])
  const likedTaste = uniqueBySpotifyId(sources.likes ?? [])
  const fallbackTaste =
    recentTaste.length === 0 && likedTaste.length === 0
      ? uniqueBySpotifyId(sources.homeFallback ?? [])
      : []

  const seedPool: string[] = []
  const seenUris = new Set<string>()
  const pushUri = (t: Track) => {
    const uri = spotifyTrackUri(t)
    if (!uri || seenUris.has(uri) || seedPool.length >= MAX_SEED_POOL) return
    seenUris.add(uri)
    seedPool.push(uri)
  }

  for (const t of interleaveArrays(recentTaste, likedTaste)) pushUri(t)
  for (const t of fallbackTaste) pushUri(t)

  return { recentTaste, likedTaste, fallbackTaste, seedPool }
}

/**
 * Picks up to `count` diverse seed tracks from distinct primary artists, mixing recent taste and
 * liked gems while rotating away from `avoidSeedIds`.
 */
export function pickDiverseSeeds(
  recentTaste: readonly Track[],
  likedTaste: readonly Track[],
  fallbackTaste: readonly Track[],
  options: { count?: number; roll?: number; avoidSeedIds?: ReadonlySet<string> } = {},
): Track[] {
  const count = options.count ?? 3
  const avoid = options.avoidSeedIds ?? new Set<string>()
  const rng = mulberry32(Math.imul(options.roll ?? 1, 2654435761))

  const split = (list: readonly Track[]) => {
    const fresh: Track[] = []
    const stale: Track[] = []
    for (const t of list) {
      const id = spotifyIdFromTrack(t)
      if (!id) continue
      if (avoid.has(id)) stale.push(t)
      else fresh.push(t)
    }
    return { fresh: shuffled(fresh, rng), stale: shuffled(stale, rng) }
  }

  const rec = split(recentTaste)
  const lik = split(likedTaste)
  const fb = split(fallbackTaste)

  // Mix recent listening and liked gems before falling back to previously-used seeds or home tracks.
  const ordered: Track[] = []
  const seenIds = new Set<string>()
  for (const group of [
    interleaveArrays(rec.fresh, lik.fresh),
    interleaveArrays(rec.stale, lik.stale),
    fb.fresh,
    fb.stale,
  ]) {
    for (const t of group) {
      const id = spotifyIdFromTrack(t)
      if (!id || seenIds.has(id)) continue
      seenIds.add(id)
      ordered.push(t)
    }
  }

  const picked: Track[] = []
  const pickedArtists = new Set<string>()
  for (const t of ordered) {
    if (picked.length >= count) break
    const a = primaryArtistKey(t)
    if (a && pickedArtists.has(a)) continue
    picked.push(t)
    if (a) pickedArtists.add(a)
  }
  for (const t of ordered) {
    if (picked.length >= count) break
    const id = spotifyIdFromTrack(t)
    if (!picked.some((p) => spotifyIdFromTrack(p) === id)) picked.push(t)
  }
  return picked
}

/**
 * Caps tracks per primary artist and reorders minimally so the same artist never plays back-to-back.
 */
export function spaceByArtist(
  tracks: readonly Track[],
  options: { maxPerArtist?: number; prevArtistKey?: string; limit?: number } = {},
): Track[] {
  const maxPerArtist = options.maxPerArtist ?? 2
  const limit = options.limit ?? tracks.length
  const prevKey = options.prevArtistKey ?? ''
  const counts = new Map<string, number>()
  const capped: Track[] = []

  for (const t of tracks) {
    const a = primaryArtistKey(t)
    if (a) {
      const c = counts.get(a) ?? 0
      if (c >= maxPerArtist) continue
      counts.set(a, c + 1)
    }
    capped.push(t)
  }

  const out: Track[] = []
  const deferred: Track[] = []
  let lastArtist = prevKey

  const drainDeferred = () => {
    let progressed = true
    while (progressed && out.length < limit && deferred.length > 0) {
      progressed = false
      const idx = deferred.findIndex((d) => {
        const a = primaryArtistKey(d)
        return !a || a !== lastArtist
      })
      if (idx >= 0) {
        const [item] = deferred.splice(idx, 1)
        out.push(item!)
        lastArtist = primaryArtistKey(item!)
        progressed = true
      }
    }
  }

  for (const t of capped) {
    if (out.length >= limit) break
    const a = primaryArtistKey(t)
    if (a && a === lastArtist) {
      deferred.push(t)
      continue
    }
    out.push(t)
    lastArtist = a
    drainDeferred()
  }

  // Try inserting any leftover deferred tracks into an earlier non-adjacent slot.
  for (const t of deferred) {
    if (out.length >= limit) break
    const a = primaryArtistKey(t)
    let inserted = false
    for (let i = 0; i <= out.length; i++) {
      const before = i === 0 ? prevKey : primaryArtistKey(out[i - 1]!)
      const after = i < out.length ? primaryArtistKey(out[i]!) : ''
      if ((!a || before !== a) && (!a || after !== a)) {
        out.splice(i, 0, t)
        inserted = true
        break
      }
    }
    if (!inserted && out.length === 0) {
      out.push(t)
    }
  }

  return out.slice(0, limit)
}

export function spotifyMixSubtitle(seeds: readonly Track[]): string {
  const names = [
    ...new Set(
      seeds
        .map((s) => (s.artists?.[0]?.name || s.artist || '').trim())
        .filter(Boolean),
    ),
  ].slice(0, 3)
  if (!names.length) return 'Новые треки по вашим вкусам'
  return `Новые треки по мотивам ${names.join(', ')}`
}

function collectKnown(sources: {
  likes?: readonly Track[]
  recent?: readonly Track[]
  history?: readonly Track[]
}) {
  const knownIds = new Set<string>()
  const knownFingerprints = new Set<string>()
  const recentIds = new Set<string>()
  const recentFingerprints = new Set<string>()

  const add = (list: readonly Track[] | undefined, isRecent: boolean) => {
    if (!list) return
    for (const t of list) {
      if (!t) continue
      const id = spotifyIdFromTrack(t)
      if (id) {
        knownIds.add(id)
        if (isRecent) recentIds.add(id)
      }
      const fp = trackFingerprint(t)
      if (fp) {
        knownFingerprints.add(fp)
        if (isRecent) recentFingerprints.add(fp)
      }
    }
  }

  add(sources.likes, false)
  add(sources.recent, true)
  add(sources.history, true)
  return { knownIds, knownFingerprints, recentIds, recentFingerprints }
}

function countNovelTracks(
  buckets: readonly (readonly Track[])[],
  knownIds: ReadonlySet<string>,
  knownFingerprints: ReadonlySet<string>,
  seedIds: ReadonlySet<string>,
  avoidKeys: ReadonlySet<string>,
  maxPerArtist = 2,
): number {
  const seenIds = new Set<string>()
  const seenFps = new Set<string>()
  const artistCounts = new Map<string, number>()
  let count = 0
  for (const bucket of buckets) {
    for (const t of bucket) {
      if (!isPlayableSpotify(t)) continue
      const id = spotifyIdFromTrack(t)!
      if (seedIds.has(id) || knownIds.has(id) || avoidKeys.has(t.key) || seenIds.has(id)) continue
      const fp = trackFingerprint(t)
      if (fp && (knownFingerprints.has(fp) || seenFps.has(fp))) continue
      const artist = primaryArtistKey(t)
      if (artist) {
        const current = artistCounts.get(artist) ?? 0
        if (current >= maxPerArtist) continue
        artistCounts.set(artist, current + 1)
      }
      seenIds.add(id)
      if (fp) seenFps.add(fp)
      count++
    }
  }
  return count
}

export interface BuildDiscoveryWaveOptions {
  likes?: readonly Track[]
  recent?: readonly Track[]
  history?: readonly Track[]
  homeFallback?: readonly Track[]
  roll: number
  avoidSeedIds?: ReadonlySet<string>
  avoidTrackKeys?: ReadonlySet<string>
  limit?: number
  fetchTrackRadio: (seedUri: string) => Promise<Track[]>
  fetchArtistRelated?: (artistId: string) => Promise<Array<{ id: string; name: string }>>
  fetchArtist?: (artistId: string) => Promise<{ tracks: Track[] }>
}

/**
 * Pure, DI-friendly core generator for Spotify's predominantly-NEW Infinite Discovery Mix:
 *  - Selects up to 3 diverse seeds from distinct artists across recent + liked taste.
 *  - Fetches track radios in parallel; boosts with related artists' top tracks if < 18 new tracks.
 *  - Excludes already-liked IDs, recent plays, AND cross-service `artist::title` history fingerprints.
 *  - Interleaves across buckets, caps to 2 tracks/artist, and prevents back-to-back same artist.
 */
export async function buildDiscoveryWave(options: BuildDiscoveryWaveOptions): Promise<SpotifyMixWave> {
  const limit = options.limit ?? 30
  const avoidKeys = options.avoidTrackKeys ?? new Set<string>()
  const taste = assembleTastePool({
    likes: options.likes,
    recent: options.recent,
    history: options.history,
    homeFallback: options.homeFallback,
  })
  const seeds = pickDiverseSeeds(taste.recentTaste, taste.likedTaste, taste.fallbackTaste, {
    count: 3,
    roll: options.roll,
    avoidSeedIds: options.avoidSeedIds,
  })
  if (!seeds.length) {
    return {
      tracks: [],
      seeds: [],
      seedPool: taste.seedPool,
      usedSeedUris: [],
      subtitle: spotifyMixSubtitle([]),
    }
  }

  const usedSeedUris = seeds.map((s) => spotifyTrackUri(s)!).filter(Boolean)
  const seedIds = new Set(seeds.map((s) => spotifyIdFromTrack(s)!).filter(Boolean))
  const known = collectKnown({
    likes: options.likes,
    recent: options.recent,
    history: options.history,
  })
  const rngSeed = (Math.imul(options.roll, 1597334677) + (seeds[0]!.id || 17)) >>> 0
  const rng = mulberry32(rngSeed)

  const settledRadios = await Promise.allSettled(usedSeedUris.map((uri) => options.fetchTrackRadio(uri)))
  const buckets: Track[][] = settledRadios.map((res) =>
    res.status === 'fulfilled' ? shuffled(res.value.filter(isPlayableSpotify), rng) : [],
  )

  const initialNovel = countNovelTracks(buckets, known.knownIds, known.knownFingerprints, seedIds, avoidKeys)

  // Discovery boost fallback when user already knows most of the track-radio hits.
  if (initialNovel < NOVEL_BOOST_THRESHOLD && options.fetchArtistRelated && options.fetchArtist) {
    const seedArtistIds: string[] = []
    for (const s of seeds) {
      const aid = s.artists?.find((a) => typeof a?.id === 'string' && VALID_SPOTIFY_ID.test(a.id))?.id
      if (aid && !seedArtistIds.includes(aid)) seedArtistIds.push(aid)
      if (seedArtistIds.length >= 2) break
    }
    if (seedArtistIds.length > 0) {
      const relSettled = await Promise.allSettled(seedArtistIds.map((aid) => options.fetchArtistRelated!(aid)))
      const seedArtistSet = new Set(seedArtistIds)
      const relatedPool: Array<{ id: string; name: string }> = []
      const seenRel = new Set<string>()
      for (const r of relSettled) {
        if (r.status !== 'fulfilled') continue
        for (const artist of r.value) {
          if (!artist?.id || !VALID_SPOTIFY_ID.test(artist.id)) continue
          if (seedArtistSet.has(artist.id) || seenRel.has(artist.id)) continue
          seenRel.add(artist.id)
          relatedPool.push(artist)
        }
      }
      const pickedRelated = shuffled(relatedPool, rng).slice(0, 2)
      if (pickedRelated.length > 0) {
        const artistPages = await Promise.allSettled(pickedRelated.map((rel) => options.fetchArtist!(rel.id)))
        for (const page of artistPages) {
          if (page.status === 'fulfilled' && page.value?.tracks?.length) {
            buckets.push(shuffled(page.value.tracks.filter(isPlayableSpotify), rng))
          }
        }
      }
    }
  }

  // Round-robin interleave across buckets, separating novelty tiers.
  const seenIds = new Set<string>()
  const seenKeys = new Set<string>()
  const seenFps = new Set<string>()
  const tier1Fresh: Track[] = []
  const tier2FreshSessionRepeat: Track[] = []
  const tier3FamiliarNonRecent: Track[] = []
  const tier4LastResort: Track[] = []

  const maxLen = buckets.reduce((m, b) => Math.max(m, b.length), 0)
  for (let i = 0; i < maxLen; i++) {
    for (const bucket of buckets) {
      const t = bucket[i]
      if (!t || !isPlayableSpotify(t)) continue
      const id = spotifyIdFromTrack(t)!
      if (seedIds.has(id) || seenIds.has(id) || seenKeys.has(t.key)) continue
      const fp = trackFingerprint(t)
      if (fp && seenFps.has(fp)) continue
      seenIds.add(id)
      seenKeys.add(t.key)
      if (fp) seenFps.add(fp)

      const isKnown = known.knownIds.has(id) || Boolean(fp && known.knownFingerprints.has(fp))
      const isRecent = known.recentIds.has(id) || Boolean(fp && known.recentFingerprints.has(fp))

      if (!isKnown && !avoidKeys.has(t.key)) {
        tier1Fresh.push(t)
      } else if (!isKnown) {
        tier2FreshSessionRepeat.push(t)
      } else if (!isRecent && !avoidKeys.has(t.key)) {
        tier3FamiliarNonRecent.push(t)
      } else {
        tier4LastResort.push(t)
      }
    }
  }

  const novelCandidates: Track[] = [...tier1Fresh]
  if (novelCandidates.length < limit) novelCandidates.push(...tier2FreshSessionRepeat)
  const novelSpaced = spaceByArtist(novelCandidates, { maxPerArtist: 2, limit })

  let tracks: Track[]
  if (novelSpaced.length >= NOVEL_FALLBACK_THRESHOLD) {
    tracks = novelSpaced
  } else if (novelSpaced.length > 0 || tier3FamiliarNonRecent.length > 0) {
    // Top up only to NOVEL_FALLBACK_THRESHOLD so a small discovery batch is never drowned in familiar replays.
    const target = Math.min(limit, NOVEL_FALLBACK_THRESHOLD)
    const need = Math.max(0, target - novelSpaced.length)
    if (need > 0 && tier3FamiliarNonRecent.length > 0) {
      const existingCounts = new Map<string, number>()
      for (const t of novelSpaced) {
        const a = primaryArtistKey(t)
        if (a) existingCounts.set(a, (existingCounts.get(a) ?? 0) + 1)
      }
      const allowedFamiliar: Track[] = []
      const addedCounts = new Map<string, number>()
      for (const t of tier3FamiliarNonRecent) {
        const a = primaryArtistKey(t)
        if (a) {
          const used = (existingCounts.get(a) ?? 0) + (addedCounts.get(a) ?? 0)
          if (used >= 2) continue
          addedCounts.set(a, (addedCounts.get(a) ?? 0) + 1)
        }
        allowedFamiliar.push(t)
      }
      const prevArtistKey = novelSpaced.length ? primaryArtistKey(novelSpaced[novelSpaced.length - 1]!) : ''
      const familiarTopUp = spaceByArtist(allowedFamiliar, { maxPerArtist: 2, prevArtistKey, limit: need })
      tracks = [...novelSpaced, ...familiarTopUp]
    } else {
      tracks = novelSpaced
    }
  } else {
    tracks = spaceByArtist(tier4LastResort, { maxPerArtist: 2, limit })
  }

  return {
    tracks,
    seeds,
    seedPool: taste.seedPool,
    usedSeedUris,
    subtitle: spotifyMixSubtitle(seeds),
  }
}

/**
 * Selects the next unused Spotify seed URI for infinite replenishment:
 *  1. Unused URI from `source.seedPool` (preferring an artist not yet seeded).
 *  2. Fallback to an unused playable Spotify track already in `queue` (radiating outward from
 *     `queue.pos`, preferring an artist whose seed hasn't been used yet).
 */
export function pickNextSpotifySeed(
  source: { seed?: string; seedPool?: readonly string[]; usedSeeds?: readonly string[] },
  queue: QueueState<Track>,
  extraExclude?: ReadonlySet<string>,
): string | null {
  const used = new Set<string>(source.usedSeeds ?? [])
  // Treat `source.seed` as already used so legacy single-seed sessions rotate to another track first.
  if (source.seed) used.add(source.seed)
  if (extraExclude) {
    for (const u of extraExclude) used.add(u)
  }

  const uriToArtist = new Map<string, string>()
  const usedArtists = new Set<string>()
  for (const item of queue.items) {
    const uri = spotifyTrackUri(item)
    if (!uri) continue
    const a = primaryArtistKey(item)
    if (a) {
      uriToArtist.set(uri, a)
      if (used.has(uri)) usedArtists.add(a)
    }
  }

  const pool = source.seedPool ?? []
  for (const uri of pool) {
    if (!uri || used.has(uri)) continue
    const a = uriToArtist.get(uri)
    if (!a || !usedArtists.has(a)) return uri
  }
  for (const uri of pool) {
    if (uri && !used.has(uri)) return uri
  }

  // Radiate outward from current queue position so replenishment follows the listener's recent vibe.
  const orderedTracks: Track[] = []
  const len = queue.order.length
  const center = Math.max(0, Math.min(len - 1, queue.pos))
  if (len > 0) {
    const visited = new Set<number>()
    const visit = (pos: number) => {
      if (pos < 0 || pos >= len || visited.has(pos)) return
      visited.add(pos)
      const item = queue.items[queue.order[pos]!]
      if (item && isPlayableSpotify(item)) orderedTracks.push(item)
    }
    visit(center)
    for (let delta = 1; visited.size < len; delta++) {
      visit(center - delta)
      visit(center + delta)
    }
  }

  for (const t of orderedTracks) {
    const uri = spotifyTrackUri(t)
    if (!uri || used.has(uri)) continue
    const a = primaryArtistKey(t)
    if (!a || !usedArtists.has(a)) return uri
  }
  for (const t of orderedTracks) {
    const uri = spotifyTrackUri(t)
    if (uri && !used.has(uri)) return uri
  }

  // Last-resort fallback for a legacy single-track radio queue where no other track exists yet.
  if (
    source.seed &&
    !source.usedSeeds?.includes(source.seed) &&
    !extraExclude?.has(source.seed)
  ) {
    return source.seed
  }

  return null
}

/**
 * Novelty-first filter for infinite Spotify Discovery Mix replenishment:
 * excludes existing queue tracks (by key, ID, and fingerprint), excludes known history/likes
 * fingerprints & IDs, caps artist repetition, and avoids back-to-back collision with the queue tail.
 */
export function filterDiscoveryReplenishment(
  incoming: readonly Track[],
  options: {
    queueItems: readonly Track[]
    history: readonly Track[]
    likes: readonly Track[]
    lastQueuedTrack?: Track | null
    limit?: number
  },
): { novel: Track[]; familiar: Track[]; combined: Track[] } {
  const limit = options.limit ?? 25
  const queueKeys = new Set<string>()
  const queueIds = new Set<string>()
  const queueFps = new Set<string>()

  for (const t of options.queueItems) {
    queueKeys.add(t.key)
    const id = spotifyIdFromTrack(t)
    if (id) queueIds.add(id)
    const fp = trackFingerprint(t)
    if (fp) queueFps.add(fp)
  }

  const known = collectKnown({ likes: options.likes, history: options.history })
  const seenIds = new Set<string>()
  const seenKeys = new Set<string>()
  const seenFps = new Set<string>()
  const rawNovel: Track[] = []
  const rawFamiliar: Track[] = []
  const rawLastResort: Track[] = []

  for (const t of incoming) {
    if (!isPlayableSpotify(t)) continue
    const id = spotifyIdFromTrack(t)!
    if (queueKeys.has(t.key) || queueIds.has(id) || seenKeys.has(t.key) || seenIds.has(id)) continue
    const fp = trackFingerprint(t)
    if (fp && (queueFps.has(fp) || seenFps.has(fp))) continue
    seenKeys.add(t.key)
    seenIds.add(id)
    if (fp) seenFps.add(fp)

    const isKnown = known.knownIds.has(id) || Boolean(fp && known.knownFingerprints.has(fp))
    if (!isKnown) {
      rawNovel.push(t)
    } else if (!known.recentIds.has(id) && !(fp && known.recentFingerprints.has(fp))) {
      rawFamiliar.push(t)
    } else {
      rawLastResort.push(t)
    }
  }

  const prevArtistKey = options.lastQueuedTrack ? primaryArtistKey(options.lastQueuedTrack) : ''
  const novel = spaceByArtist(rawNovel, { maxPerArtist: 2, prevArtistKey, limit })
  const familiar = spaceByArtist(rawFamiliar, { maxPerArtist: 2, prevArtistKey, limit })
  const combined =
    novel.length >= 5
      ? novel
      : rawNovel.length > 0 || rawFamiliar.length > 0
        ? spaceByArtist([...rawNovel, ...rawFamiliar], { maxPerArtist: 2, prevArtistKey, limit })
        : spaceByArtist(rawLastResort, { maxPerArtist: 2, prevArtistKey, limit: Math.min(limit, 10) })

  return { novel, familiar, combined }
}

export function appendUsedSeeds(existing: readonly string[] | undefined, added: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const u of [...(existing ?? []), ...added]) {
    if (!u || seen.has(u)) continue
    seen.add(u)
    out.push(u)
  }
  return out.length > MAX_USED_SEEDS ? out.slice(-MAX_USED_SEEDS) : out
}

// Session-level exploration memory so «Подобрать другую волну» always explores fresh discoveries.
let sessionRoll = 1 + (Date.now() % 9973)
const recentSeedIds = new Set<string>()
const recentMixKeys = new Set<string>()

export function getSpotifyMixRoll(): number {
  return sessionRoll
}

export function nextSpotifyMixRoll(): number {
  sessionRoll += 1
  return sessionRoll
}

export function resetSpotifyMixSession(): void {
  recentSeedIds.clear()
  recentMixKeys.clear()
}

/**
 * Live Spotify Discovery Mix builder used by `SpotifyHomeBody` and `usePlayer.playSpotifyMix()`.
 */
export async function buildSpotifyDiscoveryMix(options: {
  roll?: number
  recentTracks?: readonly Track[]
  homeFallback?: readonly Track[]
  homeFallbackPlaylists?: readonly Playlist[]
  history?: readonly Track[]
} = {}): Promise<SpotifyMixWave> {
  const sp = await import('./api')
  const cachedLikes = readCachedSpotifyLikes(defaultQueryClient)

  const [likesRes, recentRes] = await Promise.allSettled([
    sp.getLikes(0, 50),
    options.recentTracks?.length ? Promise.resolve(options.recentTracks) : sp.getRecentTracks(30),
  ])

  const mergedLikes: Track[] = []
  const seenLikeKeys = new Set<string>()
  for (const t of [...(likesRes.status === 'fulfilled' ? likesRes.value.items : []), ...cachedLikes]) {
    if (!seenLikeKeys.has(t.key)) {
      seenLikeKeys.add(t.key)
      mergedLikes.push(t)
    }
  }
  const recent = recentRes.status === 'fulfilled' ? recentRes.value : (options.recentTracks ?? [])

  let localHistory = options.history
  if (!localHistory) {
    const { usePlayer } = await import('../player/store')
    localHistory = usePlayer.getState().history
  }

  const roll = options.roll ?? sessionRoll
  let homeFallback: Track[] = [...(options.homeFallback ?? [])]

  // Brand-new Spotify accounts often have playlist/album shelves on Home with zero standalone tracks.
  const hasPersonalSeeds =
    mergedLikes.some(isPlayableSpotify) ||
    recent.some(isPlayableSpotify) ||
    localHistory.some(isPlayableSpotify)
  if (!hasPersonalSeeds && !homeFallback.some(isPlayableSpotify) && options.homeFallbackPlaylists?.length) {
    const validPlaylists = options.homeFallbackPlaylists.filter(
      (pl) => typeof pl?.spotifyId === 'string' && VALID_SPOTIFY_ID.test(pl.spotifyId),
    )
    if (validPlaylists.length) {
      const picked = shuffled(validPlaylists, mulberry32(Math.imul(roll, 1103515245))).slice(0, 2)
      const fetched = await Promise.allSettled(
        picked.map((pl) => sp.getPlaylistOrAlbum(pl.spotifyId!, pl.type === 'album' ? 'album' : 'playlist')),
      )
      for (const res of fetched) {
        if (res.status === 'fulfilled' && res.value?.tracks?.length) {
          homeFallback.push(...res.value.tracks.filter(isPlayableSpotify).slice(0, 15))
        }
      }
    }
  }

  const wave = await buildDiscoveryWave({
    likes: mergedLikes,
    recent,
    history: localHistory,
    homeFallback,
    roll,
    avoidSeedIds: recentSeedIds,
    avoidTrackKeys: recentMixKeys,
    limit: 30,
    fetchTrackRadio: (uri) => sp.getTrackRadio(uri),
    fetchArtistRelated: (aid) => sp.getArtistRelated(aid),
    fetchArtist: (aid) => sp.getArtist(aid),
  })

  if (wave.tracks.length) {
    if (wave.seeds.length) {
      if (recentSeedIds.size > 18) recentSeedIds.clear()
      for (const s of wave.seeds) {
        const id = spotifyIdFromTrack(s)
        if (id) recentSeedIds.add(id)
      }
    }
    if (recentMixKeys.size > 90) recentMixKeys.clear()
    for (const t of wave.tracks.slice(0, 18)) recentMixKeys.add(t.key)
  }

  return wave
}
