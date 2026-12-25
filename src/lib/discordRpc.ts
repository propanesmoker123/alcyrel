import { trackLink } from '../app/trackActions'
import { clampPlaybackRate, onSpeedChange, useEqualizer } from '../player/equalizer'
import { usePlayer } from '../player/store'
import { spotifyPosition, useSpotify, type SpotifyTrack } from '../spotify/runtime'
import { normalizeCode } from '../together/code'
import { MAX_LISTENERS } from '../together/protocol'
import { useTogether, type TogetherState } from '../together/session'
import { isLocalTrack, serviceOf, type ServiceId, type Track } from '../vk/models'
import { useSettings } from './settings'
import { invoke, isTauri } from './tauri'

export const TOGETHER_JOIN_BASE_URL = 'https://alcyrel.space/join/#'

export interface DiscordPresenceUpdate {
  title: string
  artist: string
  album: string | null
  serviceName: string
  coverUrl: string | null
  trackUrl: string | null
  joinUrl: string | null
  durationSec: number
  positionSec: number
  playing: boolean
}

export interface DiscordRpcStatus {
  configured: boolean
  connected: boolean
}

export interface DiscordPlaybackState {
  playing?: boolean
  isPlaying?: boolean
  position: number
  duration?: number
  playbackRate?: number
}

const DEBOUNCE_MS = 400
const SEEK_JUMP_THRESHOLD_SEC = 3
const MAX_COVER_URL_LEN = 256
const MAX_TRACK_URL_LEN = 512

const SERVICE_NAMES: Record<ServiceId, string> = {
  vk: 'VK Музыка',
  sc: 'SoundCloud',
  spotify: 'Spotify',
  youtube: 'YouTube',
}

const ALLOWED_TRACK_ROOTS = ['vk.com', 'vk.ru', 'soundcloud.com', 'youtube.com'] as const

function publicHttpsUrl(raw: string | null | undefined, maxLen: number): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > maxLen) return null
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return null
  const schemeIdx = trimmed.indexOf('://')
  if (schemeIdx < 0) return null
  const rest = trimmed.slice(schemeIdx + 3)
  const authority = rest.split(/[/?#]/, 1)[0] ?? ''
  if (!authority || authority.includes('@') || authority.includes(':')) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return null
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
  if (!host || !host.includes('.')) return null
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return null
  if (/^\d+(?:\.\d+){3}$/.test(host) || host.startsWith('[')) return null
  return trimmed
}

function isAllowedTrackHost(host: string): boolean {
  const clean = host.toLowerCase().replace(/\.$/, '')
  if (clean === 'open.spotify.com' || clean === 'youtu.be' || clean === 'www.youtu.be') return true
  return ALLOWED_TRACK_ROOTS.some((root) => clean === root || clean.endsWith(`.${root}`))
}

function publicTrackUrl(raw: string | null | undefined): string | null {
  const valid = publicHttpsUrl(raw, MAX_TRACK_URL_LEN)
  if (!valid) return null
  const parsed = new URL(valid)
  if (!isAllowedTrackHost(parsed.hostname)) return null
  // Skip bare homepage fallbacks (e.g. `https://soundcloud.com/` when permalink is absent).
  if (parsed.pathname === '/' && !parsed.search && !parsed.hash) return null
  return valid
}

function pickPublicCoverUrl(candidates: Array<string | null | undefined>): string | null {
  for (const candidate of candidates) {
    const valid = publicHttpsUrl(candidate, MAX_COVER_URL_LEN)
    if (valid) return valid
  }
  return null
}

function safeDuration(raw: number | undefined, fallback = 0): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  if (Number.isFinite(fallback) && fallback > 0) return fallback
  return 0
}

function safePosition(raw: number, durationSec: number): number {
  if (!Number.isFinite(raw) || raw < 0) return 0
  return durationSec > 0 ? Math.min(raw, durationSec) : raw
}

/**
 * Returns the public `https://alcyrel.space/join/#CODE` handoff link only when the user is
 * actively hosting an open, non-full, code-based «Слушать вместе» room and opted in.
 * Private VK-friends rooms (`friendsOnly`) are never exposed.
 */
export function activeTogetherJoinUrl(
  room: Pick<TogetherState, 'phase' | 'role' | 'code' | 'friendsOnly' | 'listeners' | 'offline'>,
  enabled: boolean,
): string | null {
  if (!enabled) return null
  if (room.role !== 'host' || room.phase !== 'live' || room.friendsOnly || room.offline) return null
  if (room.listeners.length >= MAX_LISTENERS) return null
  const code = room.code ? normalizeCode(room.code) : null
  if (!code) return null
  return `${TOGETHER_JOIN_BASE_URL}${code}`
}

/** Builds a Discord Rich Presence update payload for any player track (VK, SC, Spotify, YouTube, or local). */
export function buildDiscordPayload(
  track: Track | null | undefined,
  state: DiscordPlaybackState,
  joinUrl: string | null = null,
): DiscordPresenceUpdate | null {
  if (!track) return null
  const title = track.title.trim()
  if (!title) return null

  const local = isLocalTrack(track)
  const service = serviceOf(track)
  const serviceName = local ? 'Локальный файл' : SERVICE_NAMES[service]
  const coverUrl = pickPublicCoverUrl([track.cover?.l, track.cover?.m, track.cover?.s])

  let trackUrl: string | null = null
  if (!local) {
    if (service !== 'vk' || track.id !== 0) {
      trackUrl = publicTrackUrl(trackLink(track))
    }
  }

  const rawDurationSec = track.isLive ? 0 : safeDuration(state.duration, track.duration)
  const rawPositionSec = safePosition(state.position, rawDurationSec)
  const speedApplies = local || (service !== 'youtube' && service !== 'spotify')
  const rate =
    speedApplies && typeof state.playbackRate === 'number' && Number.isFinite(state.playbackRate)
      ? clampPlaybackRate(state.playbackRate)
      : 1
  const durationSec = rawDurationSec > 0 ? rawDurationSec / rate : 0
  const positionSec = rawPositionSec > 0 ? rawPositionSec / rate : 0
  const playing = Boolean(state.playing ?? state.isPlaying)

  return {
    title,
    artist: track.artist.trim(),
    album: track.album?.title?.trim() || null,
    serviceName,
    coverUrl,
    trackUrl,
    joinUrl: joinUrl ?? null,
    durationSec,
    positionSec,
    playing,
  }
}

function buildSpotifyDiscordPayload(
  track: SpotifyTrack | null | undefined,
  playing: boolean,
  position: number,
  joinUrl: string | null = null,
): DiscordPresenceUpdate | null {
  if (!track) return null
  const title = track.title.trim()
  if (!title) return null

  const durationSec = safeDuration(track.duration)
  const positionSec = safePosition(position, durationSec)
  const coverUrl = pickPublicCoverUrl([track.coverLarge, track.cover])
  const trackUrl = track.trackId
    ? publicTrackUrl(`https://open.spotify.com/track/${track.trackId}`)
    : null

  return {
    title,
    artist: track.artist.trim(),
    album: track.album.trim() || null,
    serviceName: SERVICE_NAMES.spotify,
    coverUrl,
    trackUrl,
    joinUrl: joinUrl ?? null,
    durationSec,
    positionSec,
    playing,
  }
}

interface SyncSnapshot {
  key: string
  payload: DiscordPresenceUpdate
}

interface SyncAnchor {
  key: string
  payload: DiscordPresenceUpdate
  at: number
}

function currentSnapshot(): { snapshot: SyncSnapshot | null; holdForLoad: boolean } {
  const joinUrl = activeTogetherJoinUrl(
    useTogether.getState(),
    useSettings.getState().discordRpcTogether,
  )
  const sp = useSpotify.getState()
  if (sp.owner) {
    if (!sp.track) return { snapshot: null, holdForLoad: false }
    const payload = buildSpotifyDiscordPayload(sp.track, sp.playing, spotifyPosition(sp), joinUrl)
    if (!payload) return { snapshot: null, holdForLoad: false }
    const key = `spotify:${sp.track.trackId ?? ''}:${payload.title}\u0000${payload.artist}`
    return { snapshot: { key, payload }, holdForLoad: false }
  }

  const player = usePlayer.getState()
  if (!player.current) return { snapshot: null, holdForLoad: false }
  // Avoid flickering to a paused presence while switching between tracks.
  if (player.isLoading && !player.isPlaying) return { snapshot: null, holdForLoad: true }

  const payload = buildDiscordPayload(
    player.current,
    {
      playing: player.isPlaying,
      position: player.position,
      duration: player.duration,
      playbackRate: useEqualizer.getState().playbackRate,
    },
    joinUrl,
  )
  if (!payload) return { snapshot: null, holdForLoad: false }
  return { snapshot: { key: player.current.key, payload }, holdForLoad: false }
}

function needsSync(prev: SyncAnchor | null, next: SyncSnapshot, now: number): boolean {
  if (!prev) return true
  if (prev.key !== next.key) return true
  const a = prev.payload
  const b = next.payload
  if (
    a.playing !== b.playing ||
    a.title !== b.title ||
    a.artist !== b.artist ||
    a.album !== b.album ||
    a.serviceName !== b.serviceName ||
    a.coverUrl !== b.coverUrl ||
    a.trackUrl !== b.trackUrl ||
    a.joinUrl !== b.joinUrl ||
    Math.abs(a.durationSec - b.durationSec) > 1
  ) {
    return true
  }
  const expectedPos = a.positionSec + (a.playing ? Math.max(0, now - prev.at) / 1000 : 0)
  return Math.abs(b.positionSec - expectedPos) > SEEK_JUMP_THRESHOLD_SEC
}

/** Queries whether Discord Rich Presence has a compiled client ID and an active IPC pipe. */
export async function getDiscordRpcStatus(): Promise<DiscordRpcStatus> {
  if (!isTauri()) return { configured: false, connected: false }
  try {
    const res = await invoke<DiscordRpcStatus>('discord_rpc_status')
    if (res && typeof res.configured === 'boolean' && typeof res.connected === 'boolean') {
      return res
    }
    return { configured: false, connected: false }
  } catch {
    return { configured: false, connected: false }
  }
}

/**
 * Synchronizes player & Spotify playback state to the Rust Discord Rich Presence backend.
 * Returns a cleanup function that unsubscribes all listeners and cancels pending timers.
 */
export function startDiscordRpcSync(): () => void {
  if (!isTauri()) return () => {}

  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let anchor: SyncAnchor | null = null
  let pendingAnchor: SyncAnchor | null = null
  let hasSentPresence = false

  const cancelPending = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    pendingAnchor = null
  }

  const clearNow = (force = false) => {
    cancelPending()
    anchor = null
    if (!force && !hasSentPresence) return
    hasSentPresence = false
    void invoke('discord_rpc_clear').catch(() => {})
  }

  const flush = () => {
    timer = undefined
    pendingAnchor = null
    if (stopped) return
    if (!useSettings.getState().discordRpc) {
      clearNow()
      return
    }
    const { snapshot, holdForLoad } = currentSnapshot()
    if (holdForLoad) return
    if (!snapshot) {
      clearNow()
      return
    }
    const now = Date.now()
    if (!needsSync(anchor, snapshot, now)) return
    anchor = { key: snapshot.key, payload: snapshot.payload, at: now }
    hasSentPresence = true
    void invoke('discord_rpc_update', { update: snapshot.payload }).catch(() => {})
  }

  const schedule = () => {
    if (stopped) return
    if (!useSettings.getState().discordRpc) {
      clearNow()
      return
    }
    const { snapshot, holdForLoad } = currentSnapshot()
    if (holdForLoad) return
    if (!snapshot) {
      clearNow()
      return
    }
    const now = Date.now()
    if (!needsSync(anchor, snapshot, now)) {
      cancelPending()
      return
    }
    // Keep the existing debounce timer alive through normal 250ms timeupdate ticks so steady
    // playback never starves the 400ms flush; only reset on track/play-state/seek changes.
    if (timer !== undefined && pendingAnchor && !needsSync(pendingAnchor, snapshot, now)) {
      return
    }
    cancelPending()
    pendingAnchor = { key: snapshot.key, payload: snapshot.payload, at: now }
    timer = setTimeout(flush, DEBOUNCE_MS)
  }

  const unsubSettings = useSettings.subscribe((s, prev) => {
    if (s.discordRpc !== prev.discordRpc) {
      if (!s.discordRpc) {
        clearNow(true)
      } else {
        schedule()
      }
      return
    }
    if (s.discordRpc && s.discordRpcTogether !== prev.discordRpcTogether) {
      schedule()
    }
  })

  const unsubTogether = useTogether.subscribe(() => {
    if (useSettings.getState().discordRpc) schedule()
  })

  const unsubSpeed = onSpeedChange(() => {
    if (useSettings.getState().discordRpc && !useSpotify.getState().owner) schedule()
  })

  const unsubPlayer = usePlayer.subscribe(() => {
    if (!useSpotify.getState().owner) schedule()
  })

  const unsubSpotify = useSpotify.subscribe((sp, prev) => {
    if (sp.owner !== prev.owner || sp.owner) schedule()
  })

  if (useSettings.getState().discordRpc) {
    schedule()
  }

  return () => {
    stopped = true
    cancelPending()
    unsubSettings()
    unsubTogether()
    unsubSpeed()
    unsubPlayer()
    unsubSpotify()
  }
}
