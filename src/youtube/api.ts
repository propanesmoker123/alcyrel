import { invoke, isTauri } from '../lib/tauri'
import type { Lyrics, Playlist, Track } from '../vk/models'
import { useYtLocal } from './localStore'
import { ytCaptionsToLyrics, ytPlaylistToPlaylist, ytVideoToTrack } from './normalize'
import { useYtSession } from './session'
import { useYtStreamMeta, type YtResolvedStream } from './streamCache'
import type {
  YtCaptionLine,
  YtChannelItem,
  YtChip,
  YtHomeFeed,
  YtSearchResults,
  YtSectionKind,
  YtSectionResponse,
  YtStreamResponse,
} from './types'

export interface NormalizedYtHome {
  chips: YtChip[]
  activeChip: string
  shelves: { title: string; items: Track[] }[]
  items: Track[]
  continuation: string | null
  signedIn: boolean
}

export interface NormalizedYtSearch {
  videos: Track[]
  playlists: Playlist[]
  channels: YtChannelItem[]
  continuation: string | null
}

export interface NormalizedYtSection {
  title: string
  subtitle: string | null
  avatar: string | null
  banner: string | null
  subscribed: boolean | null
  videos: Track[]
  playlists: Playlist[]
  chips: YtChip[]
  continuation: string | null
  signedIn: boolean
}

export type YtSearchSort = 'relevance' | 'date' | 'views' | 'rating'
export type YtSearchUploadDate = 'any' | 'hour' | 'today' | 'week' | 'month' | 'year'
export type YtSearchDuration = 'any' | 'short' | 'medium' | 'long'
export type YtSearchItemType = 'all' | 'video' | 'channel' | 'playlist'

export interface YtSearchFilters {
  sort: YtSearchSort
  uploadDate: YtSearchUploadDate
  duration: YtSearchDuration
  itemType: YtSearchItemType
}

export const DEFAULT_YT_SEARCH_FILTERS: YtSearchFilters = {
  sort: 'relevance',
  uploadDate: 'any',
  duration: 'any',
  itemType: 'all',
}

export function isDefaultYtSearchFilters(f: YtSearchFilters): boolean {
  return (
    f.sort === DEFAULT_YT_SEARCH_FILTERS.sort &&
    f.uploadDate === DEFAULT_YT_SEARCH_FILTERS.uploadDate &&
    f.duration === DEFAULT_YT_SEARCH_FILTERS.duration &&
    f.itemType === DEFAULT_YT_SEARCH_FILTERS.itemType
  )
}

/** Backend `yt_search` args: defaults become `null` so no `params` is sent to InnerTube. */
export function ytSearchFilterArgs(f: YtSearchFilters): {
  sort: string | null
  uploadDate: string | null
  duration: string | null
  itemType: string | null
} {
  return {
    sort: f.sort === 'relevance' ? null : f.sort,
    uploadDate: f.uploadDate === 'any' ? null : f.uploadDate,
    duration: f.duration === 'any' ? null : f.duration,
    itemType: f.itemType === 'all' ? null : f.itemType,
  }
}

export async function setYouTubeChannelSubscribed(channelId: string, subscribe: boolean): Promise<void> {
  const prev = useYtLocal.getState().subscribedChannels[channelId]
  useYtLocal.getState().setChannelSubscribedLocal(channelId, subscribe)
  if (!isTauri()) return
  try {
    await invoke('yt_subscribe', { channelId, subscribe })
  } catch (e) {
    if (prev === undefined) {
      const next = { ...useYtLocal.getState().subscribedChannels }
      delete next[channelId]
      useYtLocal.setState({ subscribedChannels: next })
    } else {
      useYtLocal.getState().setChannelSubscribedLocal(channelId, prev)
    }
    throw e
  }
}

function hydrateLiked(t: Track): Track {
  const local = useYtLocal.getState()
  const override = local.getLikedOverride(t.key)
  if (override !== undefined) return t.liked === override ? t : { ...t, liked: override }
  const liked = t.liked || local.isLikedLocal(t.key)
  return liked === t.liked ? t : { ...t, liked }
}

export async function getHomeFeed(opts?: {
  chipId?: string
  continuation?: string | null
  queryFallback?: string | null
}): Promise<NormalizedYtHome> {
  if (!isTauri()) {
    return {
      chips: [
        { id: 'music', label: 'Музыка', selected: true },
        { id: 'all', label: 'Все', selected: false },
      ],
      activeChip: opts?.chipId ?? 'music',
      shelves: [],
      items: [],
      continuation: null,
      signedIn: false,
    }
  }
  const raw = await invoke<YtHomeFeed>('yt_home', {
    chipId: opts?.chipId ?? 'music',
    continuation: opts?.continuation ?? null,
    queryFallback: opts?.queryFallback ?? null,
  })
  return {
    chips: raw.chips,
    activeChip: raw.activeChip,
    shelves: raw.shelves.map((sh) => ({
      title: sh.title,
      items: sh.items.map((v) => hydrateLiked(ytVideoToTrack(v))),
    })),
    items: raw.items.map((v) => hydrateLiked(ytVideoToTrack(v))),
    continuation: raw.continuation ?? null,
    signedIn: raw.signedIn,
  }
}

export async function searchYouTube(
  query: string,
  continuation?: string | null,
  filters: YtSearchFilters = DEFAULT_YT_SEARCH_FILTERS,
): Promise<NormalizedYtSearch> {
  const q = query.trim()
  if ((!q && !continuation) || !isTauri()) {
    return { videos: [], playlists: [], channels: [], continuation: null }
  }
  const raw = await invoke<YtSearchResults>('yt_search', {
    query: q,
    continuation: continuation ?? null,
    ...ytSearchFilterArgs(filters),
  })
  return {
    videos: raw.videos.map((v) => hydrateLiked(ytVideoToTrack(v))),
    playlists: raw.playlists.map(ytPlaylistToPlaylist),
    channels: raw.channels,
    continuation: raw.continuation ?? null,
  }
}

export async function getSection(
  kind: YtSectionKind,
  targetId?: string,
  continuation?: string | null,
): Promise<NormalizedYtSection> {
  const local = useYtLocal.getState()
  const isLikedSection = kind === 'liked' || (kind === 'playlist-detail' && (targetId === 'LL' || targetId === 'VLLL'))
  const isWatchLaterSection = kind === 'watch-later' || (kind === 'playlist-detail' && (targetId === 'WL' || targetId === 'VLWL'))
  if (!isTauri()) {
    return {
      title: kind,
      subtitle: null,
      avatar: null,
      banner: null,
      subscribed: null,
      videos: kind === 'history' ? local.history : isWatchLaterSection ? local.watchLater : isLikedSection ? local.liked : [],
      playlists: [],
      chips: [],
      continuation: null,
      signedIn: false,
    }
  }
  const raw = await invoke<YtSectionResponse>('yt_section', {
    kind,
    targetId: targetId ?? null,
    continuation: continuation ?? null,
  })
  const remoteVideos = raw.videos.map((v) => hydrateLiked(ytVideoToTrack(v, isLikedSection)))
  if (isLikedSection) local.rememberServerLiked(remoteVideos)
  if (isWatchLaterSection) local.rememberServerWatchLater(remoteVideos)

  // Merge local fallback seamlessly on the first page for History, Watch Later (WL), and Liked (LL)
  let merged = remoteVideos
  if (!continuation) {
    if (kind === 'history') {
      const seen = new Set(local.history.map((t) => t.key))
      merged = [...local.history, ...remoteVideos.filter((t) => !seen.has(t.key))]
    } else if (isWatchLaterSection) {
      const seen = new Set(local.watchLater.map((t) => t.key))
      merged = [...local.watchLater, ...remoteVideos.filter((t) => !seen.has(t.key))]
    } else if (isLikedSection) {
      const seen = new Set(local.liked.map((t) => t.key))
      merged = [...local.liked, ...remoteVideos.filter((t) => !seen.has(t.key))]
    }
  }

  return {
    title: raw.title,
    subtitle: raw.subtitle ?? null,
    avatar: raw.avatar ?? null,
    banner: raw.banner ?? null,
    subscribed: raw.subscribed ?? null,
    videos: merged,
    playlists: raw.playlists.map(ytPlaylistToPlaylist),
    chips: raw.chips ?? [],
    continuation: raw.continuation ?? null,
    signedIn: raw.signedIn,
  }
}

export function extractVideoId(track: Pick<Track, 'youtubeId' | 'key' | 'permalink'>): string | null {
  if (track.youtubeId && /^[A-Za-z0-9_-]{11}$/.test(track.youtubeId)) return track.youtubeId
  if (track.key.startsWith('yt_')) {
    const sub = track.key.slice(3)
    if (/^[A-Za-z0-9_-]{11}$/.test(sub)) return sub
  }
  if (track.permalink) {
    try {
      const v = new URL(track.permalink).searchParams.get('v')
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v
    } catch {
      /* ignore */
    }
  }
  return null
}

const inflightStreams = new Map<string, Promise<YtResolvedStream>>()

export async function resolveYouTubeStream(
  track: Pick<Track, 'youtubeId' | 'key' | 'permalink'>,
  force = false,
): Promise<YtResolvedStream> {
  const videoId = extractVideoId(track)
  if (!videoId) throw new Error('Некорректный идентификатор видео YouTube')

  if (!force) {
    const cached = useYtStreamMeta.getState().getValid(videoId)
    if (cached) return cached
    const pending = inflightStreams.get(videoId)
    if (pending) return pending
  }

  const task = (async () => {
    const res = await invoke<YtStreamResponse>('yt_stream', { videoId })
    const entry: YtResolvedStream = {
      videoId,
      audioUrl: res.audioUrl,
      videoUrl: res.videoUrl ?? null,
      videoQuality: res.videoQuality ?? null,
      videoFormats: res.videoFormats ?? [],
      hlsUrl: res.hlsUrl ?? null,
      durationSec: res.durationSec,
      isLive: res.isLive,
      chapters: res.chapters ?? [],
      captionTracks: res.captionTracks ?? [],
      related: (res.related ?? []).map((v) => hydrateLiked(ytVideoToTrack(v))),
      fetchedAt: Date.now(),
    }
    useYtStreamMeta.getState().put(entry)
    return entry
  })().finally(() => {
    if (inflightStreams.get(videoId) === task) inflightStreams.delete(videoId)
  })

  inflightStreams.set(videoId, task)
  return task
}

export async function fetchYouTubeCaptionLines(baseUrl: string): Promise<YtCaptionLine[]> {
  if (!isTauri() || !baseUrl) return []
  return invoke<YtCaptionLine[]>('yt_captions', { baseUrl }).catch(() => [])
}

export function pickCaptionTrack<T extends { languageCode: string }>(
  tracks: readonly T[],
  preferredLang: string | null | undefined,
): T | null {
  if (!tracks.length) return null
  const clean = preferredLang?.trim()
  if (clean) {
    const exact = tracks.find((c) => c.languageCode === clean)
    if (exact) return exact
    const base = clean.split('-')[0].toLowerCase()
    const prefix = tracks.find((c) => {
      const lc = c.languageCode.toLowerCase()
      return lc === base || lc.startsWith(`${base}-`)
    })
    if (prefix) return prefix
  }
  return tracks[0] ?? null
}

export async function getYouTubeCaptions(track: Track, preferredLangOverride?: string | null): Promise<Lyrics | null> {
  if (!isTauri()) return null
  const videoId = extractVideoId(track)
  if (!videoId) return null
  let meta = useYtStreamMeta.getState().getValid(videoId)
  if (!meta) {
    meta = await resolveYouTubeStream(track).catch(() => null)
  }
  const tracks = meta?.captionTracks ?? []
  let preferredLang: string | null = preferredLangOverride ?? useYtLocal.getState().captionLang
  if (!preferredLang) {
    try {
      preferredLang = typeof localStorage !== 'undefined' ? localStorage.getItem('nocturne:yt-captions-lang') : null
    } catch {
      preferredLang = null
    }
  }
  const capTrack = pickCaptionTrack(tracks, preferredLang)
  if (!capTrack?.baseUrl) return null
  const lines = await fetchYouTubeCaptionLines(capTrack.baseUrl)
  return ytCaptionsToLyrics(lines, capTrack.name)
}

export async function setYouTubeLiked(track: Track, liked: boolean): Promise<void> {
  const local = useYtLocal.getState()
  const snap = local.snapshotLikedEntry(track.key)
  local.setLikedLocal(track, liked)
  if (!isTauri()) return
  const videoId = extractVideoId(track)
  if (!videoId) return
  if (useYtSession.getState().phase === 'signed-in') {
    try {
      await invoke('yt_like', { videoId, like: liked })
    } catch (e) {
      useYtLocal.getState().restoreLikedEntry(snap)
      throw e
    }
  }
}

export async function toggleYouTubeWatchLater(track: Track): Promise<boolean> {
  const local = useYtLocal.getState()
  const snap = local.snapshotWatchLaterEntry(track.key)
  const added = local.toggleWatchLaterLocal(track)
  if (isTauri() && useYtSession.getState().phase === 'signed-in') {
    const videoId = extractVideoId(track)
    if (videoId) {
      try {
        await invoke('yt_watch_later_edit', { videoId, add: added })
      } catch (e) {
        useYtLocal.getState().restoreWatchLaterEntry(snap)
        throw e
      }
    }
  }
  return added
}
