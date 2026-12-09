import { create } from 'zustand'
import type { Track } from '../vk/models'
import type { YtCaptionTrack, YtChapter, YtVideoFormat } from './types'

export interface YtResolvedStream {
  videoId: string
  audioUrl: string
  videoUrl: string | null
  videoQuality: string | null
  videoFormats: YtVideoFormat[]
  hlsUrl: string | null
  durationSec: number
  isLive: boolean
  chapters: YtChapter[]
  captionTracks: YtCaptionTrack[]
  related: Track[]
  fetchedAt: number
}

interface YtStreamMetaState {
  byVideoId: Record<string, YtResolvedStream>
  put(entry: YtResolvedStream): void
  getValid(videoId: string, maxAgeMs?: number): YtResolvedStream | null
}

const DEFAULT_TTL_MS = 2.5 * 3600 * 1000

export const useYtStreamMeta = create<YtStreamMetaState>((set, get) => ({
  byVideoId: {},
  put(entry) {
    set((st) => {
      const keys = Object.keys(st.byVideoId)
      const next = { ...st.byVideoId }
      if (keys.length >= 40) {
        delete next[keys[0]!]
      }
      next[entry.videoId] = entry
      return { byVideoId: next }
    })
  },
  getValid(videoId, maxAgeMs = DEFAULT_TTL_MS) {
    const hit = get().byVideoId[videoId]
    if (!hit) return null
    if (Date.now() - hit.fetchedAt > maxAgeMs) return null
    return hit
  },
}))
