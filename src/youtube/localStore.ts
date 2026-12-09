import { create } from 'zustand'
import { debouncedSaver, loadJSON } from '../lib/persist'
import type { Track } from '../vk/models'

const KEY_HISTORY = 'yt-history'
const KEY_WATCH_LATER = 'yt-watch-later'
const KEY_LIKED = 'yt-liked'
const KEY_AUDIO_ONLY = 'nocturne:yt-audio-only'

function loadAudioOnly(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(KEY_AUDIO_ONLY) === '1'
  } catch {
    return false
  }
}

const saveHistory = debouncedSaver(KEY_HISTORY, 1000)
const saveWatchLater = debouncedSaver(KEY_WATCH_LATER, 600)
const saveLiked = debouncedSaver(KEY_LIKED, 600)

interface YtLocalState {
  history: Track[]
  watchLater: Track[]
  liked: Track[]
  recordWatch(track: Track): void
  isInWatchLater(videoIdOrKey: string): boolean
  toggleWatchLaterLocal(track: Track): boolean
  isLikedLocal(videoIdOrKey: string): boolean
  setLikedLocal(track: Track, liked: boolean): void
  /** Optimistic subscribe state per channel for this session (server header stays the source of truth). */
  subscribedChannels: Record<string, boolean>
  setChannelSubscribedLocal(channelId: string, subscribed: boolean): void
  /** «Только звук»: видеопоток не загружается и не декодируется, на экране статичное превью. */
  audioOnly: boolean
  setAudioOnly(v: boolean): void
  toggleAudioOnly(): boolean
}

function matchesId(t: Track, videoIdOrKey: string): boolean {
  return t.key === videoIdOrKey || t.youtubeId === videoIdOrKey || t.key === `yt_${videoIdOrKey}`
}

export const useYtLocal = create<YtLocalState>((set, get) => ({
  history: [],
  watchLater: [],
  liked: [],
  subscribedChannels: {},
  audioOnly: loadAudioOnly(),

  setAudioOnly(v) {
    set({ audioOnly: v })
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(KEY_AUDIO_ONLY, v ? '1' : '0')
    } catch {
      /* ignore */
    }
  },

  toggleAudioOnly() {
    const next = !get().audioOnly
    get().setAudioOnly(next)
    return next
  },

  setChannelSubscribedLocal(channelId, subscribed) {
    set({ subscribedChannels: { ...get().subscribedChannels, [channelId]: subscribed } })
  },

  recordWatch(track) {
    if (track.service !== 'youtube') return
    const prev = get().history
    if (prev[0]?.key === track.key) return
    const next = [track, ...prev.filter((t) => t.key !== track.key)].slice(0, 150)
    set({ history: next })
    saveHistory.save(next)
  },

  isInWatchLater(videoIdOrKey) {
    return get().watchLater.some((t) => matchesId(t, videoIdOrKey))
  },

  toggleWatchLaterLocal(track) {
    const prev = get().watchLater
    const exists = prev.some((t) => t.key === track.key)
    const next = exists ? prev.filter((t) => t.key !== track.key) : [track, ...prev].slice(0, 300)
    set({ watchLater: next })
    saveWatchLater.save(next)
    return !exists
  },

  isLikedLocal(videoIdOrKey) {
    return get().liked.some((t) => matchesId(t, videoIdOrKey))
  },

  setLikedLocal(track, liked) {
    const prev = get().liked.filter((t) => t.key !== track.key)
    const next = liked ? [{ ...track, liked: true }, ...prev].slice(0, 500) : prev
    set({ liked: next })
    saveLiked.save(next)
  },
}))

let loaded = false

export async function initYtLocal(): Promise<void> {
  if (loaded) return
  loaded = true
  const [history, watchLater, liked] = await Promise.all([
    loadJSON<Track[]>(KEY_HISTORY),
    loadJSON<Track[]>(KEY_WATCH_LATER),
    loadJSON<Track[]>(KEY_LIKED),
  ])
  useYtLocal.setState({
    history: Array.isArray(history) ? history : [],
    watchLater: Array.isArray(watchLater) ? watchLater : [],
    liked: Array.isArray(liked) ? liked : [],
  })
}
