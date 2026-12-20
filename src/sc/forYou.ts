import type { Track } from '../vk/models'

export interface ScForYouWave {
  tracks: Track[]
  seeds: Track[]
}

/** Deterministic PRNG (Mulberry32) so a given roll number produces a stable, varied shuffle. */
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

function artistKey(track: Track): string {
  return track.artist.trim().toLowerCase()
}

/**
 * Picks up to `count` diverse SoundCloud seed tracks from the candidate pool.
 * Prefers tracks whose IDs are not in `avoidIds` and from distinct artists so
 * hitting «Обновить» explores a genuinely fresh slice of the listener's taste.
 */
export function pickSeedTracks(
  candidates: readonly Track[],
  options: { count?: number; roll?: number; avoidIds?: ReadonlySet<number> } = {},
): Track[] {
  const count = options.count ?? 3
  const avoidIds = options.avoidIds ?? new Set<number>()
  const rng = mulberry32((options.roll ?? 1) * 2654435761)

  const unique: Track[] = []
  const seenIds = new Set<number>()
  for (const t of candidates) {
    if (t.service !== 'sc' || t.id <= 0 || !t.playable || seenIds.has(t.id)) continue
    seenIds.add(t.id)
    unique.push(t)
  }
  if (!unique.length) return []

  const fresh = unique.filter((t) => !avoidIds.has(t.id))
  const stale = unique.filter((t) => avoidIds.has(t.id))
  const ordered = [...shuffled(fresh, rng), ...shuffled(stale, rng)]

  const picked: Track[] = []
  const pickedArtists = new Set<string>()
  for (const t of ordered) {
    if (picked.length >= count) break
    const a = artistKey(t)
    if (a && pickedArtists.has(a)) continue
    picked.push(t)
    if (a) pickedArtists.add(a)
  }
  // Fill remaining slots if the user's pool only has tracks by one artist.
  for (const t of ordered) {
    if (picked.length >= count) break
    if (!picked.some((p) => p.id === t.id)) picked.push(t)
  }
  return picked
}

/**
 * Fetches related tracks for up to 3 rotated seed tracks, interleaves them for variety,
 * deduplicates, excludes the seeds themselves, and caps repetition per artist.
 */
export async function buildForYouWave(options: {
  candidates: readonly Track[]
  fetchRelated: (trackId: number, limit?: number) => Promise<Track[]>
  roll: number
  avoidSeedIds?: ReadonlySet<number>
  avoidTrackKeys?: ReadonlySet<string>
  limit?: number
}): Promise<ScForYouWave> {
  const limit = options.limit ?? 30
  const seeds = pickSeedTracks(options.candidates, {
    count: 3,
    roll: options.roll,
    avoidIds: options.avoidSeedIds,
  })
  if (!seeds.length) return { tracks: [], seeds: [] }

  const rng = mulberry32(options.roll * 1597334677 + seeds[0]!.id)
  const settled = await Promise.allSettled(seeds.map((s) => options.fetchRelated(s.id, 24)))
  const buckets: Track[][] = settled.map((r) => (r.status === 'fulfilled' ? shuffled(r.value, rng) : []))

  const seedIds = new Set(seeds.map((s) => s.id))
  const avoidKeys = options.avoidTrackKeys ?? new Set<string>()
  const seenKeys = new Set<string>()
  const artistCounts = new Map<string, number>()
  const primary: Track[] = []
  const secondary: Track[] = []

  const maxLen = buckets.reduce((m, b) => Math.max(m, b.length), 0)
  for (let i = 0; i < maxLen; i++) {
    for (const bucket of buckets) {
      const t = bucket[i]
      if (!t || !t.playable || seedIds.has(t.id) || seenKeys.has(t.key)) continue
      seenKeys.add(t.key)
      const a = artistKey(t)
      const count = a ? (artistCounts.get(a) ?? 0) : 0
      if (count >= 2) {
        secondary.push(t)
        continue
      }
      if (avoidKeys.has(t.key)) {
        secondary.push(t)
        continue
      }
      if (a) artistCounts.set(a, count + 1)
      primary.push(t)
      if (primary.length >= limit) break
    }
    if (primary.length >= limit) break
  }

  for (const t of secondary) {
    if (primary.length >= limit) break
    primary.push(t)
  }

  return { tracks: primary, seeds }
}

/** Human-friendly subtitle listing the seed artists used to build the wave. */
export function waveSubtitle(seeds: readonly Track[], trackCount: number): string {
  const artists = [...new Set(seeds.map((s) => s.artist.trim()).filter(Boolean))].slice(0, 3)
  if (!artists.length) return trackCount > 0 ? `Свежая подборка · ${trackCount} треков` : 'Свежая подборка'
  return `По мотивам ${artists.join(', ')}`
}
