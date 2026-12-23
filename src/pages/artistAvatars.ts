import type { QueryClient } from '@tanstack/react-query'
import { queryClient as defaultQueryClient } from '../app/queryClient'
import { useService } from '../app/service'
import { useScSession } from '../sc/session'
import { useSpotifySession } from '../spotify/session'
import { serviceOf, type Cover, type ServiceId } from '../vk/models'

const VALID_SPOTIFY_ID = /^[A-Za-z0-9]{22}$/
const IMAGE_URL_RE = /^(https?:\/\/|data:image\/)/i
const DEFAULT_AVATAR_RE = /default_avatar/i

/** Batch size matching `rankedCoverLookup` so scanning large histories never stalls the main thread. */
const HISTORY_SLICE_SIZE = 128
/** Scan at least this many newest entries for solo artists so multi-service IDs/avatars aren't missed. */
const SOLO_METADATA_WINDOW = 256
const DEFAULT_CONCURRENCY = 2

export const normalizeArtistName = (value: string): string =>
  value.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ')

export const stripYouTubeTopic = (value: string): string =>
  value.replace(/\s*-\s*Topic$/i, '').trim()

export function isValidAvatarUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false
  const trimmed = url.trim()
  return IMAGE_URL_RE.test(trimmed) && !DEFAULT_AVATAR_RE.test(trimmed)
}

/**
 * Multi-artist collaboration strings (e.g. `умрувмае, whoisnewell`, `A feat. B`, `A & B`, `A x B`)
 * should display their exact collab track cover from history rather than an ambiguous solo portrait.
 */
export function isCollabArtist(artist: string): boolean {
  const trimmed = artist.trim()
  if (!trimmed) return false
  if (/.+,\s*\S/.test(trimmed)) return true
  if (/\S[\s(\[]+(?:feat\.?|ft\.?|featuring)(?:\.|\s+)\S/i.test(trimmed)) return true
  if (/\S\s+&\s+\S/.test(trimmed)) return true
  if (/\S\s+[x×]\s+\S/i.test(trimmed)) return true
  return false
}

export interface ArtistHistoryEntry {
  artist: string
  title?: string
  subtitle?: string
  cover?: Cover
  service?: ServiceId
  artists?: { id?: string; name: string }[]
  channelId?: string
  channelAvatar?: string
}

export interface ArtistHistoryInfo {
  cover?: string
  channelAvatar?: string
  services: ServiceId[]
  spotifyArtistId?: string
  scUserId?: number
  youtubeChannelId?: string
}

function pickTrackCover(cover: Cover | undefined): string | undefined {
  if (!cover) return undefined
  const hit = [cover.m, cover.s, cover.l].find(isValidAvatarUrl)
  return hit ? hit.trim() : undefined
}

/**
 * Batched scan of listening history (newest first, 128 items per step) for the currently visible
 * artist rows. Extracts the newest valid track cover plus service/ID hints without indexing the
 * full history.
 */
export function rankedArtistHistoryLookup(
  history: readonly ArtistHistoryEntry[],
  artists: readonly string[],
) {
  const remaining = new Set<string>()
  const collabKeys = new Set<string>()
  for (const name of artists) {
    if (typeof name !== 'string') continue
    const key = normalizeArtistName(name)
    if (!key) continue
    remaining.add(key)
    if (isCollabArtist(name)) collabKeys.add(key)
  }
  const entries = new Map<string, ArtistHistoryInfo>()
  let offset = 0

  function step(): boolean {
    if (!remaining.size || offset >= history.length) return true
    const end = Math.min(history.length, offset + HISTORY_SLICE_SIZE)
    for (let i = offset; i < end; i++) {
      if (!remaining.size) break
      const t = history[i]
      if (!t || typeof t.artist !== 'string' || !t.artist.trim()) continue
      const key = normalizeArtistName(t.artist)
      if (!remaining.has(key)) continue

      let info = entries.get(key)
      if (!info) {
        info = { services: [] }
        entries.set(key, info)
      }

      const svc = serviceOf(t)
      if (!info.services.includes(svc)) info.services.push(svc)

      if (svc === 'spotify' && !info.spotifyArtistId && Array.isArray(t.artists)) {
        const hit = t.artists.find(
          (a) =>
            typeof a?.name === 'string' &&
            typeof a?.id === 'string' &&
            VALID_SPOTIFY_ID.test(a.id) &&
            normalizeArtistName(a.name) === key,
        )
        if (hit?.id) info.spotifyArtistId = hit.id
      }

      if (svc === 'sc' && !info.scUserId && Array.isArray(t.artists)) {
        const hit = t.artists.find(
          (a) => typeof a?.name === 'string' && normalizeArtistName(a.name) === key && Number(a.id) > 0,
        )
        const num = hit?.id ? Number(hit.id) : 0
        if (Number.isSafeInteger(num) && num > 0) info.scUserId = num
      }

      if (svc === 'youtube') {
        if (!info.youtubeChannelId && typeof t.channelId === 'string' && t.channelId.trim()) {
          info.youtubeChannelId = t.channelId.trim()
        }
        if (!info.channelAvatar && isValidAvatarUrl(t.channelAvatar)) {
          info.channelAvatar = t.channelAvatar.trim()
        }
      }

      if (!info.cover) {
        const cover = pickTrackCover(t.cover)
        if (cover) info.cover = cover
      }

      // Collab rows only need their newest track cover.
      // Solo rows stop early once they have both a cover AND a direct Spotify/YouTube portrait hint
      // (or once past the recent metadata window).
      if (
        info.cover &&
        (collabKeys.has(key) ||
          Boolean(info.spotifyArtistId) ||
          Boolean(info.channelAvatar) ||
          i >= SOLO_METADATA_WINDOW)
      ) {
        remaining.delete(key)
      }
    }
    offset = end
    if (offset >= SOLO_METADATA_WINDOW) {
      for (const key of remaining) {
        if (entries.get(key)?.cover) remaining.delete(key)
      }
    }
    return !remaining.size || offset >= history.length
  }

  return { entries, step }
}

type NamedAvatar = { name?: unknown; username?: unknown; avatar?: unknown }

function matchExactNamedAvatar(
  list: unknown,
  targetKey: string,
  stripTopic = false,
): string | null {
  if (!Array.isArray(list)) return null
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const rec = item as NamedAvatar
    if (!isValidAvatarUrl(rec.avatar)) continue
    const names = [rec.name, rec.username].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    for (const candidate of names) {
      const normalized = normalizeArtistName(stripTopic ? stripYouTubeTopic(candidate) : candidate)
      if (normalized === targetKey) return rec.avatar.trim()
    }
  }
  return null
}

function matchYouTubeVideosAvatar(list: unknown, ytTargetKey: string): string | null {
  if (!Array.isArray(list)) return null
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const rec = item as { artist?: unknown; channelAvatar?: unknown }
    if (typeof rec.artist !== 'string' || !isValidAvatarUrl(rec.channelAvatar)) continue
    if (normalizeArtistName(stripYouTubeTopic(rec.artist)) === ytTargetKey) {
      return rec.channelAvatar.trim()
    }
  }
  return null
}

function unwrapPages<T>(data: unknown): T[] {
  if (!data || typeof data !== 'object') return []
  const pages = (data as { pages?: unknown }).pages
  if (Array.isArray(pages)) return pages.filter((p): p is T => Boolean(p && typeof p === 'object'))
  return [data as T]
}

/** Step A (0 network): inspect already-cached TanStack Query payloads for an exact artist portrait match. */
export function findAvatarInQueryCache(
  qc: QueryClient,
  artistName: string,
  options: { allowYouTube?: boolean } = {},
): string | null {
  const key = normalizeArtistName(artistName)
  if (!key) return null
  const ytKey = normalizeArtistName(stripYouTubeTopic(artistName))
  let ytHit: string | null = null

  for (const q of qc.getQueryCache().getAll()) {
    const data = q.state.data
    if (!data || typeof data !== 'object') continue
    const root = String(q.queryKey[0] ?? '')

    if (root === 'sp-artists' || root === 'sp-artist-related') {
      const hit = matchExactNamedAvatar(data, key)
      if (hit) return hit
    } else if (root === 'sp-artist') {
      const artist = (data as { artist?: unknown }).artist
      const hit = matchExactNamedAvatar(artist ? [artist] : [], key)
      if (hit) return hit
    } else if (root === 'sp-search') {
      const hit = matchExactNamedAvatar((data as { artists?: unknown }).artists, key)
      if (hit) return hit
    } else if (root === 'sp-home' || root === 'sp-category') {
      const obj = data as { artists?: unknown; sections?: Array<{ artists?: unknown }> }
      const top = matchExactNamedAvatar(obj.artists, key)
      if (top) return top
      if (Array.isArray(obj.sections)) {
        for (const sec of obj.sections) {
          const hit = matchExactNamedAvatar(sec?.artists, key)
          if (hit) return hit
        }
      }
    } else if (root === 'sc-user') {
      const hit = matchExactNamedAvatar([data], key)
      if (hit) return hit
    } else if (root === 'sc-search') {
      const hit = matchExactNamedAvatar((data as { users?: unknown }).users, key)
      if (hit) return hit
    } else if (root === 'sc-feed-people') {
      const hit = matchExactNamedAvatar(data, key)
      if (hit) return hit
    } else if (root === 'sc-following-users') {
      const obj = data as { items?: unknown; pages?: Array<{ items?: unknown }> }
      const direct = matchExactNamedAvatar(obj.items, key)
      if (direct) return direct
      if (Array.isArray(obj.pages)) {
        for (const page of obj.pages) {
          const hit = matchExactNamedAvatar(page?.items, key)
          if (hit) return hit
        }
      }
    } else if (options.allowYouTube && !ytHit && root === 'yt-search') {
      for (const page of unwrapPages<{ channels?: unknown; videos?: unknown }>(data)) {
        ytHit = matchExactNamedAvatar(page.channels, ytKey, true) ?? matchYouTubeVideosAvatar(page.videos, ytKey)
        if (ytHit) break
      }
    } else if (options.allowYouTube && !ytHit && (root === 'yt-section' || root === 'yt-entity')) {
      const subKind = String(q.queryKey[1] ?? '')
      const allowPageHeader =
        root === 'yt-entity'
          ? subKind !== 'playlist-detail'
          : subKind === '' || subKind === 'channel' || subKind === 'channel-detail'
      for (const page of unwrapPages<{ title?: unknown; avatar?: unknown; videos?: unknown }>(data)) {
        if (allowPageHeader) {
          ytHit = matchExactNamedAvatar([{ name: page.title, avatar: page.avatar }], ytKey, true)
          if (ytHit) break
        }
        ytHit = matchYouTubeVideosAvatar(page.videos, ytKey)
        if (ytHit) break
      }
    } else if (options.allowYouTube && !ytHit && root === 'yt-home') {
      for (const page of unwrapPages<{ items?: unknown; shelves?: Array<{ items?: unknown }> }>(data)) {
        ytHit = matchYouTubeVideosAvatar(page.items, ytKey)
        if (ytHit) break
        if (Array.isArray(page.shelves)) {
          for (const shelf of page.shelves) {
            ytHit = matchYouTubeVideosAvatar(shelf?.items, ytKey)
            if (ytHit) break
          }
        }
        if (ytHit) break
      }
    }
  }

  return ytHit
}

export interface ArtistAvatarDeps {
  queryClient: QueryClient
  activeService: ServiceId
  spotifyReady: boolean
  spotifyChecking: boolean
  scReady: boolean
  scChecking: boolean
  spGetArtist: (id: string) => Promise<{ artist?: { name?: string; avatar?: string | null } } | null>
  spSearch: (q: string) => Promise<{ artists?: Array<{ name?: string; avatar?: string | null }> }>
  scGetUser: (id: number) => Promise<{ name?: string; username?: string; avatar?: string | null } | null>
  scSearch: (q: string) => Promise<{ users?: Array<{ name?: string; username?: string; avatar?: string | null }> }>
  ytSearch: (q: string) => Promise<{ channels?: Array<{ name?: string; avatar?: string | null }> }>
}

function defaultDeps(): ArtistAvatarDeps {
  const sp = useSpotifySession.getState()
  const sc = useScSession.getState()
  return {
    queryClient: defaultQueryClient,
    activeService: useService.getState().current,
    spotifyReady: sp.phase === 'signed-in' && !sp.regionBlocked,
    spotifyChecking: sp.phase === 'checking',
    scReady: sc.phase === 'signed-in',
    scChecking: sc.phase === 'checking',
    spGetArtist: async (id) => {
      const api = await import('../spotify/api')
      return api.getArtist(id)
    },
    spSearch: async (q) => {
      const api = await import('../spotify/api')
      return api.search(q)
    },
    scGetUser: async (id) => {
      const api = await import('../sc/api')
      return api.getUser(id)
    },
    scSearch: async (q) => {
      const api = await import('../sc/api')
      return api.search(q)
    },
    ytSearch: async (q) => {
      const api = await import('../youtube/api')
      return api.searchYouTube(q, null, {
        sort: 'relevance',
        uploadDate: 'any',
        duration: 'any',
        itemType: 'channel',
      })
    },
  }
}

type ProviderId = 'spotify' | 'sc' | 'youtube'

const avatarCache = new Map<string, string | null>()
/** Tracks which API providers already returned a miss per artist so newly eligible services can still resolve without re-querying failed providers. */
const attemptedProviders = new Map<string, Set<ProviderId>>()
const inflightLookups = new Map<string, Promise<string | null>>()

export function getCachedArtistAvatar(artist: string): string | null | undefined {
  const key = normalizeArtistName(artist)
  if (!key) return null
  return avatarCache.get(key)
}

export function clearArtistAvatarCache(): void {
  avatarCache.clear()
  attemptedProviders.clear()
  inflightLookups.clear()
}

function eligibleProviders(info: Partial<ArtistHistoryInfo> | undefined, deps: ArtistAvatarDeps): ProviderId[] {
  const services = info?.services ?? []
  const ytEligible = deps.activeService === 'youtube' || services.includes('youtube')
  const providers: ProviderId[] = []
  const add = (svc: ServiceId) => {
    if (svc === 'spotify' && deps.spotifyReady && !providers.includes('spotify')) providers.push('spotify')
    else if (svc === 'sc' && deps.scReady && !providers.includes('sc')) providers.push('sc')
    else if (svc === 'youtube' && ytEligible && !providers.includes('youtube')) providers.push('youtube')
  }

  // Prefer the service(s) the artist was actually played on first (preserving exact IDs/channel matches),
  // then the active service, and finally connected Spotify / SoundCloud accounts for VK rows.
  for (const svc of services) add(svc)
  add(deps.activeService)
  add('spotify')
  add('sc')
  return providers
}

async function queryProvider(
  provider: ProviderId,
  artistName: string,
  targetKey: string,
  info: Partial<ArtistHistoryInfo> | undefined,
  deps: ArtistAvatarDeps,
): Promise<string | null> {
  try {
    if (provider === 'spotify') {
      if (info?.spotifyArtistId) {
        try {
          const res = await deps.spGetArtist(info.spotifyArtistId)
          const artist = res?.artist
          if (artist && typeof artist.name === 'string' && normalizeArtistName(artist.name) === targetKey) {
            return isValidAvatarUrl(artist.avatar) ? artist.avatar.trim() : null
          }
        } catch {
          // Fall through to Spotify search if direct artist lookup failed.
        }
      }
      const res = await deps.spSearch(artistName)
      return matchExactNamedAvatar(res?.artists, targetKey)
    }

    if (provider === 'sc') {
      if (info?.scUserId) {
        try {
          const user = await deps.scGetUser(info.scUserId)
          if (user) {
            const names = [user.name, user.username].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            if (names.some((n) => normalizeArtistName(n) === targetKey)) {
              return isValidAvatarUrl(user.avatar) ? user.avatar.trim() : null
            }
          }
        } catch {
          // Fall through to SoundCloud search.
        }
      }
      const res = await deps.scSearch(artistName)
      return matchExactNamedAvatar(res?.users, targetKey)
    }

    if (isValidAvatarUrl(info?.channelAvatar)) {
      return info.channelAvatar.trim()
    }
    const ytTarget = normalizeArtistName(stripYouTubeTopic(artistName))
    const res = await deps.ytSearch(artistName)
    return matchExactNamedAvatar(res?.channels, ytTarget, true)
  } catch {
    return null
  }
}

function resolveLocalZeroNetworkAvatar(
  artistName: string,
  key: string,
  info: Partial<ArtistHistoryInfo> | undefined,
  deps: ArtistAvatarDeps,
): string | null {
  const services = info?.services ?? []
  const ytEligible = deps.activeService === 'youtube' || services.includes('youtube')

  // Step A: 0-network QueryClient cache lookup
  const fromCache = findAvatarInQueryCache(deps.queryClient, artistName, { allowYouTube: ytEligible })
  if (fromCache) {
    avatarCache.set(key, fromCache)
    attemptedProviders.delete(key)
    return fromCache
  }

  // Direct YouTube channel avatar already captured in history (0 network)
  if (ytEligible && isValidAvatarUrl(info?.channelAvatar)) {
    const url = info.channelAvatar.trim()
    avatarCache.set(key, url)
    attemptedProviders.delete(key)
    return url
  }

  return null
}

/**
 * Resolves a real portrait URL for a single solo artist row:
 *  - Skips multi-artist collaboration strings immediately.
 *  - Deduplicates in-flight requests and caches both hits and per-provider misses in memory.
 *  - Checks TanStack Query cache (0 network) before querying eligible service APIs.
 */
export async function resolveArtistAvatar(
  artistName: string,
  info?: Partial<ArtistHistoryInfo>,
  depsOverride?: ArtistAvatarDeps,
): Promise<string | null> {
  const key = normalizeArtistName(artistName)
  if (!key || isCollabArtist(artistName)) return null
  const deps = depsOverride ?? defaultDeps()

  const cached = avatarCache.get(key)
  if (typeof cached === 'string') return cached

  const existing = inflightLookups.get(key)
  if (existing) return existing

  const localHit = resolveLocalZeroNetworkAvatar(artistName, key, info, deps)
  if (localHit) return localHit

  const providers = eligibleProviders(info, deps)
  const tried = attemptedProviders.get(key)
  const pendingProviders = tried ? providers.filter((p) => !tried.has(p)) : providers

  if (!pendingProviders.length) {
    if (!deps.spotifyChecking && !deps.scChecking) {
      avatarCache.set(key, null)
    }
    return null
  }

  const task = (async () => {
    const seen = attemptedProviders.get(key) ?? new Set<ProviderId>()
    attemptedProviders.set(key, seen)
    for (const provider of pendingProviders) {
      const hit = await queryProvider(provider, artistName.trim(), key, info, deps)
      if (hit) {
        avatarCache.set(key, hit)
        attemptedProviders.delete(key)
        return hit
      }
      seen.add(provider)
    }
    avatarCache.set(key, null)
    return null
  })().finally(() => {
    if (inflightLookups.get(key) === task) inflightLookups.delete(key)
  })

  inflightLookups.set(key, task)
  return task
}

export interface ArtistAvatarRequest {
  artist: string
  info?: Partial<ArtistHistoryInfo>
}

/**
 * Throttled visible-row batch resolver (max 2–3 concurrent API lookups).
 * Stops dequeuing new artists and suppresses stale callbacks once `signal` aborts.
 */
export async function resolveArtistAvatarsBatch(
  items: readonly ArtistAvatarRequest[],
  signal: AbortSignal | undefined,
  onResolve: (artistKey: string, url: string | null) => void,
  depsOverride?: ArtistAvatarDeps,
  maxConcurrency = DEFAULT_CONCURRENCY,
): Promise<void> {
  if (signal?.aborted || !items.length) return

  const deps = depsOverride ?? defaultDeps()

  const queue: Array<{ key: string; artist: string; info?: Partial<ArtistHistoryInfo> }> = []
  const seen = new Set<string>()
  for (const item of items) {
    const key = normalizeArtistName(item.artist)
    if (!key || seen.has(key) || isCollabArtist(item.artist)) continue
    seen.add(key)

    const cached = avatarCache.get(key)
    if (typeof cached === 'string') {
      if (!signal?.aborted) onResolve(key, cached)
      continue
    }

    const localHit = resolveLocalZeroNetworkAvatar(item.artist, key, item.info, deps)
    if (localHit) {
      if (!signal?.aborted) onResolve(key, localHit)
      continue
    }

    const providers = eligibleProviders(item.info, deps)
    const tried = attemptedProviders.get(key)
    const pendingProviders = tried ? providers.filter((p) => !tried.has(p)) : providers
    if (!pendingProviders.length) {
      if (!deps.spotifyChecking && !deps.scChecking) {
        avatarCache.set(key, null)
      }
      if (!signal?.aborted) onResolve(key, null)
      continue
    }

    queue.push({ key, artist: item.artist, info: item.info })
  }

  if (!queue.length || signal?.aborted) return

  const concurrency = Math.max(1, Math.min(3, maxConcurrency, queue.length))
  let cursor = 0

  const worker = async () => {
    while (!signal?.aborted && cursor < queue.length) {
      const item = queue[cursor++]
      if (!item) break
      const url = await resolveArtistAvatar(item.artist, item.info, deps)
      if (!signal?.aborted) {
        onResolve(item.key, url)
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()))
}

export interface ArtistAvatarLayers {
  primary?: string
  underlay?: string
}

/**
 * Selects which image layer(s) `<ArtistAvatar>` should render for the fallback chain
 * `realPhoto -> historyTrackCover -> ArtistMark` without flashing initials when `photo`
 * arrives after `fallbackCover` has already painted.
 */
export function selectArtistAvatarLayers(
  photo: string | null | undefined,
  fallbackCover: string | undefined,
  failed: Readonly<Record<string, true>>,
  loaded: Readonly<Record<string, true>>,
): ArtistAvatarLayers {
  const validPhoto = photo && !failed[photo] ? photo : undefined
  const validFallback = fallbackCover && !failed[fallbackCover] ? fallbackCover : undefined
  if (validPhoto) {
    const keepUnderlay =
      validFallback && validFallback !== validPhoto && !loaded[validPhoto] && Boolean(loaded[validFallback])
    return keepUnderlay ? { primary: validPhoto, underlay: validFallback } : { primary: validPhoto }
  }
  if (validFallback) return { primary: validFallback }
  return {}
}
