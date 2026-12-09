import type { Lyrics, Playlist, Track } from '../vk/models'
import type { YtCaptionLine, YtPlaylistItem, YtVideoItem } from './types'

function hashVideoId(id: string): number {
  let h = 0
  for (let i = 0; i < id.length; i++) {
    h = (Math.imul(31, h) + id.charCodeAt(i)) | 0
  }
  return Math.abs(h) || 1
}

/** Strips YouTube auto-generated `- Topic` and `VEVO` suffixes for clean artist display & lyric matching. */
export function cleanYouTubeChannelName(raw: string): string {
  const trimmed = raw.trim()
  const withoutTopic = trimmed.replace(/\s*-\s*Topic$/i, '').trim()
  if (/^[A-Za-z0-9]{2,}VEVO$/.test(withoutTopic) && withoutTopic.length > 4) {
    const base = withoutTopic.slice(0, -4)
    // Split CamelCase VEVO channel handles like "RickAstleyVEVO" -> "Rick Astley"
    return base.replace(/([a-z])([A-Z])/g, '$1 $2').trim() || withoutTopic
  }
  return withoutTopic || trimmed || 'YouTube'
}

export function ytVideoToTrack(v: YtVideoItem, liked = false): Track {
  const idNum = hashVideoId(v.id)
  const thumb = v.thumbnail || `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`
  const smallThumb = `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`
  const hdThumb = v.thumbnail || `https://i.ytimg.com/vi/${v.id}/hq720.jpg`

  return {
    service: 'youtube',
    youtubeId: v.id,
    channelId: v.channelId ?? undefined,
    channelAvatar: v.channelAvatar ?? undefined,
    viewsText: v.viewsText ?? undefined,
    publishedText: v.publishedText ?? undefined,
    isLive: v.isLive || undefined,
    permalink: `https://www.youtube.com/watch?v=${v.id}`,
    id: idNum,
    ownerId: 0,
    key: `yt_${v.id}`,
    artist: v.channelName || 'YouTube',
    title: v.title,
    duration: v.durationSec || 0,
    urlFetchedAt: 0,
    cover: {
      s: smallThumb,
      m: thumb,
      l: hdThumb,
    },
    explicit: false,
    artists: [{ id: v.channelId ?? undefined, name: v.channelName || 'YouTube' }],
    playable: true,
    hasLyrics: true,
    liked,
  }
}

export function ytPlaylistToPlaylist(p: YtPlaylistItem): Playlist {
  const numCount = p.countText ? Number.parseInt(p.countText.replace(/\D+/g, ''), 10) || 0 : 0
  return {
    service: 'youtube',
    youtubeId: p.id,
    permalink: `https://www.youtube.com/playlist?list=${p.id}`,
    id: hashVideoId(p.id),
    ownerId: 0,
    title: p.title,
    description: p.countText ?? undefined,
    count: numCount,
    cover: p.thumbnail ?? undefined,
    covers: p.thumbnail ? [p.thumbnail] : [],
    isOwn: false,
    isFollowed: false,
    canEdit: false,
    type: 'playlist',
    ownerName: p.channelName ?? 'YouTube',
  }
}

export function ytCaptionsToLyrics(lines: YtCaptionLine[], trackLabel?: string): Lyrics | null {
  if (!lines.length) return null
  return {
    synced: true,
    source: 'youtube',
    credits: trackLabel ? `Субтитры YouTube · ${trackLabel}` : 'Субтитры YouTube',
    lines: lines.map((line) => ({
      begin: line.startMs,
      end: line.endMs,
      text: line.text,
      words: line.words.length
        ? line.words.map((w) => ({
            begin: w.startMs,
            end: w.endMs,
            text: w.text,
          }))
        : undefined,
    })),
  }
}
