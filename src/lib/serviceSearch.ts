import type { Playlist, ServiceId, Track } from '../vk/models'

// Session cleanup removes queries by provider prefix, including the shortened sp- and yt-.
export const searchKeys: Record<ServiceId, string> = {
  vk: 'vk-all-search', sc: 'sc-all-search', spotify: 'sp-all-search', youtube: 'yt-all-search',
}

export interface UnifiedArtist {
  key: string
  service: ServiceId
  name: string
  subtitle?: string
  avatar?: string
  id: string | number
}

export interface UnifiedCollection {
  key: string
  service: ServiceId
  kind: 'playlist' | 'album'
  title: string
  subtitle?: string
  cover?: string
  playlist: Playlist
}

export interface UnifiedServicePage {
  tracks: Track[]
  artists: UnifiedArtist[]
  collections: UnifiedCollection[]
  nextCursor?: string | number
}

/** One independent query per connected service. A failed provider can be retried on its own. */
export const searchService: Record<ServiceId, (q: string) => Promise<Track[]>> = {
  vk: async (q) => (await (await import('../vk/api')).searchTracks(q)).items,
  sc: async (q) => (await (await import('../sc/api')).search(q)).tracks,
  spotify: async (q) => (await (await import('../spotify/api')).search(q)).tracks,
  youtube: async (q) => (await (await import('../youtube/api')).searchYouTube(q)).videos,
}

/** Rich search with tracks, artists/channels, albums/playlists and pagination per service. */
export async function searchServiceRich(
  service: ServiceId,
  q: string,
  cursor?: string | number,
): Promise<UnifiedServicePage> {
  if (service === 'vk') {
    const vk = await import('../vk/api')
    const offset = typeof cursor === 'number' ? cursor : 0
    if (offset > 0) {
      const page = await vk.searchTracks(q, offset, 60)
      const next = offset + page.items.length
      return {
        tracks: page.items,
        artists: [],
        collections: [],
        nextCursor: page.items.length > 0 && next < page.count ? next : undefined,
      }
    }
    const [tracksRes, albumsRes, playlistsRes] = await Promise.allSettled([
      vk.searchTracks(q, 0, 60),
      vk.searchAlbums(q, 0, 8),
      vk.searchPlaylists(q, 0, 8),
    ])
    if (tracksRes.status === 'rejected' && albumsRes.status === 'rejected' && playlistsRes.status === 'rejected') {
      throw tracksRes.reason
    }
    const page = tracksRes.status === 'fulfilled' ? tracksRes.value : { items: [], count: 0 }
    const collections: UnifiedCollection[] = []
    const seenCol = new Set<string>()
    const addCols = (list: Playlist[], kind: 'album' | 'playlist') => {
      for (const pl of list) {
        const key = `vk:${pl.ownerId}_${pl.id}`
        if (seenCol.has(key)) continue
        seenCol.add(key)
        collections.push({
          key,
          service: 'vk',
          kind,
          title: pl.title,
          subtitle: pl.ownerName || (kind === 'album' ? 'Альбом' : 'Плейлист'),
          cover: pl.cover,
          playlist: pl,
        })
      }
    }
    if (albumsRes.status === 'fulfilled') addCols(albumsRes.value.items, 'album')
    if (playlistsRes.status === 'fulfilled') addCols(playlistsRes.value.items, 'playlist')
    const artistSeen = new Set<string>()
    const artists: UnifiedArtist[] = []
    for (const t of page.items) {
      for (const a of t.artists ?? []) {
        if (!a.id || artistSeen.has(a.id)) continue
        artistSeen.add(a.id)
        artists.push({
          key: `vk:${a.id}`,
          service: 'vk',
          name: a.name,
          subtitle: 'VK Музыка',
          avatar: t.cover?.s,
          id: a.id,
        })
        if (artists.length >= 8) break
      }
      if (artists.length >= 8) break
    }
    return {
      tracks: page.items,
      artists,
      collections,
      nextCursor: page.items.length > 0 && page.items.length < page.count ? page.items.length : undefined,
    }
  }

  if (service === 'sc') {
    const sc = await import('../sc/api')
    if (typeof cursor === 'string' && cursor) {
      const page = await sc.searchTracksNext(cursor)
      return { tracks: page.items, artists: [], collections: [], nextCursor: page.next }
    }
    const res = await sc.search(q)
    return {
      tracks: res.tracks,
      artists: res.users.slice(0, 8).map((u) => ({
        key: `sc:${u.id}`,
        service: 'sc',
        name: u.name,
        subtitle: 'SoundCloud',
        avatar: u.avatar ?? undefined,
        id: u.id,
      })),
      collections: res.playlists.slice(0, 10).map((pl) => ({
        key: `sc:${pl.id}_${pl.urn ?? ''}`,
        service: 'sc',
        kind: pl.type === 'album' ? 'album' : 'playlist',
        title: pl.title,
        subtitle: pl.ownerName || 'SoundCloud',
        cover: pl.cover,
        playlist: pl,
      })),
      nextCursor: res.tracksNext,
    }
  }

  if (service === 'spotify') {
    const sp = await import('../spotify/api')
    if (cursor !== undefined) return { tracks: [], artists: [], collections: [] }
    const res = await sp.search(q)
    const collections: UnifiedCollection[] = [
      ...(res.albums ?? []).slice(0, 6).map((pl) => ({
        key: `sp:alb:${pl.spotifyId ?? pl.id}`,
        service: 'spotify' as const,
        kind: 'album' as const,
        title: pl.title,
        subtitle: pl.ownerName || 'Альбом',
        cover: pl.cover,
        playlist: pl,
      })),
      ...res.playlists.slice(0, 6).map((pl) => ({
        key: `sp:pl:${pl.spotifyId ?? pl.id}`,
        service: 'spotify' as const,
        kind: 'playlist' as const,
        title: pl.title,
        subtitle: pl.ownerName || 'Плейлист',
        cover: pl.cover,
        playlist: pl,
      })),
    ]
    return {
      tracks: res.tracks,
      artists: res.artists.slice(0, 8).map((a) => ({
        key: `sp:${a.id}`,
        service: 'spotify',
        name: a.name,
        subtitle: 'Spotify',
        avatar: a.avatar ?? undefined,
        id: a.id,
      })),
      collections,
    }
  }

  const yt = await import('../youtube/api')
  const res = await yt.searchYouTube(q, typeof cursor === 'string' ? cursor : undefined)
  return {
    tracks: res.videos,
    artists: typeof cursor === 'string'
      ? []
      : res.channels.slice(0, 8).map((ch) => ({
          key: `yt:${ch.id}`,
          service: 'youtube',
          name: ch.name,
          subtitle: ch.subscribersText || ch.handle || 'Канал YouTube',
          avatar: ch.avatar ?? undefined,
          id: ch.id,
        })),
    collections: typeof cursor === 'string'
      ? []
      : res.playlists.slice(0, 10).map((pl) => ({
          key: `yt:${pl.youtubeId ?? pl.id}`,
          service: 'youtube',
          kind: 'playlist',
          title: pl.title,
          subtitle: pl.ownerName || 'Плейлист YouTube',
          cover: pl.cover,
          playlist: pl,
        })),
    nextCursor: res.continuation ?? undefined,
  }
}
