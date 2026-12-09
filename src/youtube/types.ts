export type YtPhase = 'checking' | 'signed-in' | 'signed-out'

export interface YtUser {
  channelId?: string | null
  name: string
  handle?: string | null
  avatar?: string | null
}

export interface YtStatus {
  state: YtPhase
  user?: YtUser | null
}

export interface YtVideoItem {
  id: string
  title: string
  channelName: string
  channelId?: string | null
  channelAvatar?: string | null
  durationSec: number
  thumbnail: string
  viewsText?: string | null
  publishedText?: string | null
  isLive: boolean
}

export interface YtPlaylistItem {
  id: string
  title: string
  channelName?: string | null
  countText?: string | null
  thumbnail?: string | null
}

export interface YtChannelItem {
  id: string
  name: string
  handle?: string | null
  subscribersText?: string | null
  avatar?: string | null
}

export interface YtChip {
  id: string
  label: string
  selected: boolean
  continuation?: string | null
  queryFallback?: string | null
}

export interface YtShelf {
  title: string
  items: YtVideoItem[]
}

export interface YtHomeFeed {
  chips: YtChip[]
  activeChip: string
  shelves: YtShelf[]
  items: YtVideoItem[]
  continuation?: string | null
  signedIn: boolean
}

export interface YtSearchResults {
  videos: YtVideoItem[]
  playlists: YtPlaylistItem[]
  channels: YtChannelItem[]
  continuation?: string | null
}

export type YtSectionKind =
  | 'channel'
  | 'history'
  | 'playlists'
  | 'watch-later'
  | 'liked'
  | 'your-videos'
  | 'playlist-detail'
  | 'channel-detail'

export interface YtSectionResponse {
  title: string
  subtitle?: string | null
  avatar?: string | null
  banner?: string | null
  subscribed?: boolean | null
  videos: YtVideoItem[]
  playlists: YtPlaylistItem[]
  chips?: YtChip[]
  continuation?: string | null
  signedIn: boolean
}

export interface YtChapter {
  title: string
  startSec: number
  thumbnail?: string | null
}

export interface YtCaptionTrack {
  languageCode: string
  name: string
  baseUrl: string
  isAuto: boolean
}

export interface YtCaptionWord {
  startMs: number
  endMs: number
  text: string
}

export interface YtCaptionLine {
  startMs: number
  endMs: number
  text: string
  words: YtCaptionWord[]
}

export interface YtVideoFormat {
  qualityLabel: string
  height: number
  fps: number
  url: string
}

export interface YtStreamResponse {
  audioUrl: string
  videoUrl?: string | null
  videoQuality?: string | null
  videoFormats?: YtVideoFormat[]
  hlsUrl?: string | null
  durationSec: number
  isLive: boolean
  chapters: YtChapter[]
  captionTracks: YtCaptionTrack[]
  related: YtVideoItem[]
}
