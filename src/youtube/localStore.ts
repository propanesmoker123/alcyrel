import { create } from 'zustand'
import { debouncedSaver, loadJSON } from '../lib/persist'
import type { Track } from '../vk/models'
import type { YtPhase, YtUser } from './types'

const KEY_HISTORY = 'yt-history'
const KEY_WATCH_LATER = 'yt-watch-later'
const KEY_LIKED = 'yt-liked'
const KEY_OWNER = 'yt-local-owner'
const KEY_AUDIO_ONLY = 'nocturne:yt-audio-only'
const KEY_CAPTIONS_LANG = 'nocturne:yt-captions-lang'

function loadAudioOnly(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(KEY_AUDIO_ONLY) === '1'
  } catch {
    return false
  }
}

function loadCaptionLang(): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(KEY_CAPTIONS_LANG) : null
  } catch {
    return null
  }
}

const saveHistory = debouncedSaver(KEY_HISTORY, 1000)
const saveWatchLater = debouncedSaver(KEY_WATCH_LATER, 600)
const saveLiked = debouncedSaver(KEY_LIKED, 600)
const saveOwner = debouncedSaver(KEY_OWNER, 400)

export function ytAccountKey(phase: YtPhase, user: YtUser | null | undefined): string | null {
  if (phase === 'checking') return null
  if (phase !== 'signed-in') return 'guest'
  const id = user?.channelId?.trim() || user?.handle?.trim() || user?.name?.trim()
  return id ? `user:${id}` : 'user:signed-in'
}

export interface YtEntrySnapshot {
  owner: string | null
  key: string
  rawKey: string
  prevItem: Track | null
  prevIndex: number
  hadServerKey: boolean
  hadRawServerKey: boolean
  hasOverride: boolean
  prevOverride: boolean | undefined
  hasRawOverride: boolean
  prevRawOverride: boolean | undefined
}

interface YtLocalState {
  owner: string | null
  history: Track[]
  watchLater: Track[]
  liked: Track[]
  /** Session-only keys known to be in YouTube's Liked (LL) / Watch Later (WL) playlists. */
  serverLikedKeys: Record<string, true>
  serverWatchLaterKeys: Record<string, true>
  likedOverrides: Record<string, boolean>
  watchLaterOverrides: Record<string, boolean>
  recordWatch(track: Track): void
  clearHistory(): void
  clearUserData(nextOwner?: string | null): void
  syncAccount(nextOwner: string | null): boolean
  rememberServerLiked(tracks: Track[]): void
  rememberServerWatchLater(tracks: Track[]): void
  isInWatchLater(videoIdOrKey: string): boolean
  toggleWatchLaterLocal(track: Track): boolean
  setWatchLaterLocal(track: Track, inList: boolean): void
  snapshotWatchLaterEntry(videoIdOrKey: string): YtEntrySnapshot
  restoreWatchLaterEntry(snap: YtEntrySnapshot): void
  getLikedOverride(videoIdOrKey: string): boolean | undefined
  isLikedLocal(videoIdOrKey: string): boolean
  setLikedLocal(track: Track, liked: boolean): void
  snapshotLikedEntry(videoIdOrKey: string): YtEntrySnapshot
  restoreLikedEntry(snap: YtEntrySnapshot): void
  /** Optimistic subscribe state per channel for this session (server header stays the source of truth). */
  subscribedChannels: Record<string, boolean>
  setChannelSubscribedLocal(channelId: string, subscribed: boolean): void
  /** «Только звук»: видеопоток не загружается и не декодируется, на экране статичное превью. */
  audioOnly: boolean
  setAudioOnly(v: boolean): void
  toggleAudioOnly(): boolean
  captionLang: string | null
  setCaptionLang(lang: string | null): void
}

function normalizeYtKey(videoIdOrKey: string): string {
  return videoIdOrKey.startsWith('yt_') ? videoIdOrKey : `yt_${videoIdOrKey}`
}

function matchesId(t: Track, videoIdOrKey: string): boolean {
  return t.key === videoIdOrKey || t.youtubeId === videoIdOrKey || t.key === `yt_${videoIdOrKey}`
}

let pendingOwner: string | null = null
let localMutationGen = 0

function captureEntry(
  owner: string | null,
  list: Track[],
  serverKeys: Record<string, true>,
  overrides: Record<string, boolean>,
  videoIdOrKey: string,
): YtEntrySnapshot {
  const key = normalizeYtKey(videoIdOrKey)
  const prevIndex = list.findIndex((t) => matchesId(t, videoIdOrKey))
  return {
    owner,
    key,
    rawKey: videoIdOrKey,
    prevItem: prevIndex >= 0 ? list[prevIndex]! : null,
    prevIndex,
    hadServerKey: Boolean(serverKeys[key]),
    hadRawServerKey: Boolean(serverKeys[videoIdOrKey]),
    hasOverride: key in overrides,
    prevOverride: overrides[key],
    hasRawOverride: videoIdOrKey in overrides,
    prevRawOverride: overrides[videoIdOrKey],
  }
}

function applyEntryRestore(
  list: Track[],
  serverKeys: Record<string, true>,
  overrides: Record<string, boolean>,
  snap: YtEntrySnapshot,
  maxLen: number,
): { list: Track[]; serverKeys: Record<string, true>; overrides: Record<string, boolean> } {
  const without = list.filter((t) => !matchesId(t, snap.key) && !matchesId(t, snap.rawKey))
  let nextList = without
  if (snap.prevItem) {
    const idx = Math.max(0, Math.min(snap.prevIndex, without.length))
    nextList = [...without.slice(0, idx), snap.prevItem, ...without.slice(idx)].slice(0, maxLen)
  }
  const nextServer = { ...serverKeys }
  if (snap.hadServerKey) nextServer[snap.key] = true
  else delete nextServer[snap.key]
  if (snap.rawKey !== snap.key) {
    if (snap.hadRawServerKey) nextServer[snap.rawKey] = true
    else delete nextServer[snap.rawKey]
  }
  const nextOverrides = { ...overrides }
  if (snap.hasOverride && snap.prevOverride !== undefined) nextOverrides[snap.key] = snap.prevOverride
  else delete nextOverrides[snap.key]
  if (snap.rawKey !== snap.key) {
    if (snap.hasRawOverride && snap.prevRawOverride !== undefined) nextOverrides[snap.rawKey] = snap.prevRawOverride
    else delete nextOverrides[snap.rawKey]
  }
  return { list: nextList, serverKeys: nextServer, overrides: nextOverrides }
}

export const useYtLocal = create<YtLocalState>((set, get) => ({
  owner: null,
  history: [],
  watchLater: [],
  liked: [],
  serverLikedKeys: {},
  serverWatchLaterKeys: {},
  likedOverrides: {},
  watchLaterOverrides: {},
  subscribedChannels: {},
  audioOnly: loadAudioOnly(),
  captionLang: loadCaptionLang(),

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

  setCaptionLang(lang) {
    const clean = lang?.trim() || null
    set({ captionLang: clean })
    try {
      if (typeof localStorage !== 'undefined') {
        if (clean) localStorage.setItem(KEY_CAPTIONS_LANG, clean)
        else localStorage.removeItem(KEY_CAPTIONS_LANG)
      }
    } catch {
      /* ignore */
    }
  },

  setChannelSubscribedLocal(channelId, subscribed) {
    set({ subscribedChannels: { ...get().subscribedChannels, [channelId]: subscribed } })
  },

  clearHistory() {
    localMutationGen++
    set({ history: [] })
    saveHistory.save([])
    saveHistory.flush()
  },

  clearUserData(nextOwner = 'guest') {
    localMutationGen++
    pendingOwner = nextOwner
    set({
      owner: nextOwner,
      history: [],
      watchLater: [],
      liked: [],
      serverLikedKeys: {},
      serverWatchLaterKeys: {},
      likedOverrides: {},
      watchLaterOverrides: {},
      subscribedChannels: {},
    })
    saveHistory.save([])
    saveHistory.flush()
    saveWatchLater.save([])
    saveWatchLater.flush()
    saveLiked.save([])
    saveLiked.flush()
    saveOwner.save(nextOwner)
    saveOwner.flush()
  },

  syncAccount(nextOwner) {
    pendingOwner = nextOwner
    if (nextOwner === null) return false
    const prev = get().owner
    if (prev !== null && prev !== nextOwner) {
      if (prev === 'user:signed-in' && nextOwner.startsWith('user:')) {
        set({ owner: nextOwner })
        saveOwner.save(nextOwner)
        return false
      }
      get().clearUserData(nextOwner)
      return true
    }
    if (prev === null) {
      set({ owner: nextOwner })
      saveOwner.save(nextOwner)
    }
    return false
  },

  rememberServerLiked(tracks) {
    if (!tracks.length) return
    const { serverLikedKeys, likedOverrides } = get()
    let changed = false
    const next = { ...serverLikedKeys }
    for (const t of tracks) {
      const k = normalizeYtKey(t.key)
      if (likedOverrides[k] === false || likedOverrides[t.key] === false) continue
      if (!next[k]) {
        next[k] = true
        changed = true
      }
    }
    if (changed) set({ serverLikedKeys: next })
  },

  rememberServerWatchLater(tracks) {
    if (!tracks.length) return
    const { serverWatchLaterKeys, watchLaterOverrides } = get()
    let changed = false
    const next = { ...serverWatchLaterKeys }
    for (const t of tracks) {
      const k = normalizeYtKey(t.key)
      if (watchLaterOverrides[k] === false || watchLaterOverrides[t.key] === false) continue
      if (!next[k]) {
        next[k] = true
        changed = true
      }
    }
    if (changed) set({ serverWatchLaterKeys: next })
  },

  recordWatch(track) {
    if (track.service !== 'youtube') return
    const prev = get().history
    if (prev[0]?.key === track.key) return
    localMutationGen++
    const next = [track, ...prev.filter((t) => t.key !== track.key)].slice(0, 150)
    set({ history: next })
    saveHistory.save(next)
  },

  isInWatchLater(videoIdOrKey) {
    const k = normalizeYtKey(videoIdOrKey)
    const { watchLaterOverrides, serverWatchLaterKeys, watchLater } = get()
    if (k in watchLaterOverrides) return watchLaterOverrides[k]!
    if (videoIdOrKey in watchLaterOverrides) return watchLaterOverrides[videoIdOrKey]!
    return Boolean(serverWatchLaterKeys[k] || serverWatchLaterKeys[videoIdOrKey]) || watchLater.some((t) => matchesId(t, videoIdOrKey))
  },

  setWatchLaterLocal(track, inList) {
    localMutationGen++
    const k = normalizeYtKey(track.key)
    const prev = get().watchLater.filter((t) => !matchesId(t, track.key))
    const next = inList ? [track, ...prev].slice(0, 300) : prev
    const nextServer = { ...get().serverWatchLaterKeys }
    if (!inList) {
      delete nextServer[k]
      delete nextServer[track.key]
    }
    const nextOverrides = { ...get().watchLaterOverrides, [k]: inList }
    set({ watchLater: next, serverWatchLaterKeys: nextServer, watchLaterOverrides: nextOverrides })
    saveWatchLater.save(next)
  },

  toggleWatchLaterLocal(track) {
    const nextIn = !get().isInWatchLater(track.key)
    get().setWatchLaterLocal(track, nextIn)
    return nextIn
  },

  snapshotWatchLaterEntry(videoIdOrKey) {
    const { owner, watchLater, serverWatchLaterKeys, watchLaterOverrides } = get()
    return captureEntry(owner, watchLater, serverWatchLaterKeys, watchLaterOverrides, videoIdOrKey)
  },

  restoreWatchLaterEntry(snap) {
    const st = get()
    if (st.owner !== snap.owner) return
    localMutationGen++
    const restored = applyEntryRestore(st.watchLater, st.serverWatchLaterKeys, st.watchLaterOverrides, snap, 300)
    set({
      watchLater: restored.list,
      serverWatchLaterKeys: restored.serverKeys,
      watchLaterOverrides: restored.overrides,
    })
    saveWatchLater.save(restored.list)
  },

  getLikedOverride(videoIdOrKey) {
    const k = normalizeYtKey(videoIdOrKey)
    const { likedOverrides } = get()
    if (k in likedOverrides) return likedOverrides[k]
    if (videoIdOrKey in likedOverrides) return likedOverrides[videoIdOrKey]
    return undefined
  },

  isLikedLocal(videoIdOrKey) {
    const override = get().getLikedOverride(videoIdOrKey)
    if (override !== undefined) return override
    const k = normalizeYtKey(videoIdOrKey)
    const { serverLikedKeys, liked } = get()
    return Boolean(serverLikedKeys[k] || serverLikedKeys[videoIdOrKey]) || liked.some((t) => matchesId(t, videoIdOrKey))
  },

  setLikedLocal(track, liked) {
    localMutationGen++
    const k = normalizeYtKey(track.key)
    const prev = get().liked.filter((t) => !matchesId(t, track.key))
    const next = liked ? [{ ...track, liked: true }, ...prev].slice(0, 500) : prev
    const nextServer = { ...get().serverLikedKeys }
    if (!liked) {
      delete nextServer[k]
      delete nextServer[track.key]
    }
    const nextOverrides = { ...get().likedOverrides, [k]: liked }
    set({ liked: next, serverLikedKeys: nextServer, likedOverrides: nextOverrides })
    saveLiked.save(next)
  },

  snapshotLikedEntry(videoIdOrKey) {
    const { owner, liked, serverLikedKeys, likedOverrides } = get()
    return captureEntry(owner, liked, serverLikedKeys, likedOverrides, videoIdOrKey)
  },

  restoreLikedEntry(snap) {
    const st = get()
    if (st.owner !== snap.owner) return
    localMutationGen++
    const restored = applyEntryRestore(st.liked, st.serverLikedKeys, st.likedOverrides, snap, 500)
    set({
      liked: restored.list,
      serverLikedKeys: restored.serverKeys,
      likedOverrides: restored.overrides,
    })
    saveLiked.save(restored.list)
  },
}))

let loaded = false

export async function initYtLocal(): Promise<void> {
  if (loaded) return
  loaded = true
  const startGen = localMutationGen
  const [history, watchLater, liked, savedOwner] = await Promise.all([
    loadJSON<Track[]>(KEY_HISTORY),
    loadJSON<Track[]>(KEY_WATCH_LATER),
    loadJSON<Track[]>(KEY_LIKED),
    loadJSON<string | null>(KEY_OWNER),
  ])
  const ownerFromDisk = typeof savedOwner === 'string' && savedOwner.trim() ? savedOwner.trim() : null
  const currentOwner = pendingOwner ?? useYtLocal.getState().owner
  const isOwnerUpgrade = ownerFromDisk === 'user:signed-in' && Boolean(currentOwner?.startsWith('user:'))
  if (ownerFromDisk && currentOwner && ownerFromDisk !== currentOwner && !isOwnerUpgrade) {
    useYtLocal.getState().clearUserData(currentOwner)
    return
  }
  if (localMutationGen !== startGen) {
    if (!useYtLocal.getState().owner && ownerFromDisk) {
      useYtLocal.setState({ owner: ownerFromDisk })
    }
    return
  }
  useYtLocal.setState({
    owner: currentOwner ?? ownerFromDisk,
    history: Array.isArray(history) ? history : [],
    watchLater: Array.isArray(watchLater) ? watchLater : [],
    liked: Array.isArray(liked) ? liked : [],
  })
  if (currentOwner && ownerFromDisk !== currentOwner) {
    saveOwner.save(currentOwner)
  }
}
