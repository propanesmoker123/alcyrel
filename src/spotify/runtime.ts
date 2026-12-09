import { create } from 'zustand'
import { invoke, isTauri } from '../lib/tauri'
import { usePlayer } from '../player/store'
import type { PlayerCommand } from '../lib/events'
import {
  DEFAULT_SPOTIFY_RUNTIME,
  isSpotifySignedOut,
  readSpotifyStatus,
  SPOTIFY_FILTER_KEY,
  spotifyError,
  type SpotifyAction,
  type SpotifyBounds,
  type SpotifyStatus,
  type SpotifyTrack,
} from './status'

export {
  DEFAULT_SPOTIFY_RUNTIME,
  isSpotifySignedOut,
  readSpotifyStatus,
  SPOTIFY_FILTER_KEY,
  spotifyError,
  type SpotifyAction,
  type SpotifyBounds,
  type SpotifyStatus,
  type SpotifyTrack,
}

interface SpotifyLive {
  status: SpotifyStatus
  /** Spotify is open and is the player that media keys, the tray and the island control. */
  owner: boolean
  playing: boolean
  track: SpotifyTrack | null
  /** ms epoch of the last reading; the position moves on from there while playing */
  at: number
}
export const useSpotify = create<SpotifyLive>(() => ({ status: { open: false }, owner: false, playing: false, track: null, at: 0 }))

let available = false
let owner = false
let pages = 0
let controlEpoch = 0
let lastRoguePauseAt = 0
const sync = () => useSpotify.setState({ owner: available && owner })

export const spotifyOwnsPlayback = () => available && owner && usePlayer.getState().current?.service !== 'spotify'
export function claimSpotifyPlayback() {
  controlEpoch++
  reading = null
  available = true
  owner = true
  sync()
  usePlayer.getState().pause()
}
export function releaseSpotifyPlayback() {
  controlEpoch++
  reading = null
  available = false
  owner = false
  lastRoguePauseAt = 0
  useSpotify.setState({ owner: false, playing: false, track: null })
}
/** The Spotify page is on screen: its status is read even before the player is open. */
export function watchSpotifyPage() { pages++; return () => { pages = Math.max(0, pages - 1) } }

/** Where the Spotify track is now, moving on from the last reading while it plays. */
export function spotifyPosition(state: Pick<SpotifyLive, 'track' | 'playing' | 'at'> = useSpotify.getState(), now = Date.now()) {
  const t = state.track
  if (!t) return 0
  const moved = state.playing ? (now - state.at) / 1000 : 0
  return Math.max(0, t.duration ? Math.min(t.duration, t.position + moved) : t.position + moved)
}

const COVER = /^https:\/\/(?:i\.scdn\.co|mosaic\.scdn\.co|[a-z0-9-]+\.spotifycdn\.com)\/[^\s"'<>]{1,500}$/i
const text = (value: unknown) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 300) : '')
const seconds = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 86_400 ? value : 0)
/** The page is a remote site: keep only well-formed display fields from it. */
export function readSpotifyTrack(raw: unknown): SpotifyTrack | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (r.isAd === true) return null
  const title = text(r.title)
  if (!title) return null
  const cover = typeof r.cover === 'string' && COVER.test(r.cover) ? r.cover : undefined
  const coverLarge = typeof r.coverLarge === 'string' && COVER.test(r.coverLarge) ? r.coverLarge : cover
  const duration = seconds(r.duration)
  const volume = typeof r.volume === 'number' && Number.isFinite(r.volume) ? Math.min(1, Math.max(0, r.volume)) : null
  const trackId = typeof r.trackId === 'string' && /^[A-Za-z0-9]{22}$/.test(r.trackId) ? r.trackId : undefined
  const buffered = typeof r.buffered === 'number' && Number.isFinite(r.buffered) && r.buffered >= 0
    ? (duration ? Math.min(duration, seconds(r.buffered)) : seconds(r.buffered))
    : undefined
  return {
    trackId,
    title, artist: text(r.artist), album: text(r.album), cover, coverLarge,
    position: duration ? Math.min(duration, seconds(r.position)) : seconds(r.position), duration,
    buffered,
    liked: typeof r.liked === 'boolean' ? r.liked : null,
    shuffle: r.shuffle === true,
    repeat: r.repeat === 'one' || r.repeat === 'all' ? r.repeat : 'off',
    volume,
  }
}

let refreshSoon: ReturnType<typeof setTimeout> | undefined
export async function spotifyControl(action: SpotifyAction, value?: number) {
  if (!isTauri()) return false
  controlEpoch++
  reading = null
  const changed = await invoke<boolean>('spotify_control', value === undefined ? { action } : { action, value })
  // Spotify's bar updates a moment after a click: read it again to follow at once.
  if (changed && action !== 'reload') {
    clearTimeout(refreshSoon)
    refreshSoon = setTimeout(() => void spotifyStatus().catch(() => {}), 350)
  }
  return changed
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
export function handleSpotifyCommand(command: PlayerCommand): boolean {
  if (!spotifyOwnsPlayback() || command.type === 'showWindow') return false
  const run = (action: SpotifyAction, value?: number) => void spotifyControl(action, value).catch(() => {})
  const track = useSpotify.getState().track
  switch (command.type) {
    case 'toggle': case 'play': case 'pause': case 'next': run(command.type); break
    case 'prev': run('previous'); break
    case 'toggleShuffle': run('shuffle'); break
    case 'cycleRepeat': run('repeat'); break
    case 'toggleMute': run('mute'); break
    case 'toggleLike': run('like'); break
    case 'seek': if (track?.duration) run('seek', clamp(command.value, 0, track.duration)); break
    case 'seekBy': if (track?.duration) run('seek', clamp(spotifyPosition() + command.value, 0, track.duration)); break
    case 'volume': run('volume', clamp(command.value, 0, 1)); break
    case 'volumeBy': if (track?.volume != null) run('volume', clamp(track.volume + command.value, 0, 1)); break
  }
  // Nothing reaches the paused VK or SoundCloud track while Spotify is the player.
  return true
}

let reading: Promise<SpotifyStatus> | null = null
export function spotifyStatus(): Promise<SpotifyStatus> {
  if (!isTauri()) return Promise.resolve({ open: false })
  // One reading at a time: the page, the poller and a click may ask together.
  if (reading) return reading
  const epochAtStart = controlEpoch
  const req = invoke<SpotifyStatus>('spotify_status')
    .then((raw) => apply(raw, epochAtStart))
    .finally(() => {
      if (reading === req) reading = null
    })
  reading = req
  return req
}
function apply(raw: SpotifyStatus, epochAtStart: number): SpotifyStatus {
  const rawNp = raw.nowPlaying && typeof raw.nowPlaying === 'object' ? (raw.nowPlaying as unknown as Record<string, unknown>) : null
  const rawIsAd = rawNp?.isAd === true
  const parsedTrack = raw.open && !rawIsAd ? readSpotifyTrack(raw.nowPlaying) : null
  const status: SpotifyStatus = { ...raw, account: raw.account === 'in' || raw.account === 'out' ? raw.account : null, nowPlaying: parsedTrack }
  // Discard stale polls that started before a newer playback control or VK/SC ownership takeover.
  if (epochAtStart !== controlEpoch) return status
  available = status.open
  if (!status.open) {
    releaseSpotifyPlayback()
    useSpotify.setState({ status })
    return status
  }
  const nativeSpotify = usePlayer.getState().current?.service === 'spotify'
  // The hidden 2x2 Spotify WebView must NEVER auto-hijack playback or pause VK/SC on its own.
  // If a background ad or rogue stream starts while Alcyrel is not playing Spotify, suppress it immediately.
  if (!owner && !nativeSpotify && (status.playing === true || rawIsAd)) {
    const now = Date.now()
    if (now - lastRoguePauseAt >= 1500) {
      lastRoguePauseAt = now
      void invoke<boolean>('spotify_control', { action: 'pause' }).catch(() => {})
    }
  }
  const effectiveOwner = available && owner && !nativeSpotify
  const previous = useSpotify.getState()
  const at = Date.now()
  const track = effectiveOwner && rawIsAd && previous.track
    ? { ...previous.track, position: spotifyPosition(previous, at) }
    : parsedTrack
  useSpotify.setState({
    status,
    owner: effectiveOwner,
    playing: effectiveOwner && !rawIsAd && status.playing === true,
    track: effectiveOwner ? track : null,
    at,
  })
  return status
}

export function startSpotifyBridge(): () => void {
  if (!isTauri()) return () => {}
  // A track started in VK/SC takes over and pauses any hidden Spotify stream.
  const off = usePlayer.subscribe((state, previous) => {
    if (state.current?.service === 'spotify') {
      if (owner) {
        controlEpoch++
        reading = null
        owner = false
        useSpotify.setState({ owner: false, playing: false, track: null })
      }
    } else if (
      (state.isPlaying && (!previous.isPlaying || owner)) ||
      (previous.current?.service === 'spotify' && state.current?.key !== previous.current?.key)
    ) {
      controlEpoch++
      reading = null
      owner = false
      useSpotify.setState({ owner: false, playing: false, track: null })
      if (available) void spotifyControl('pause').catch(() => {})
    }
  })
  // Poll external Spotify only when explicitly claimed or while a Spotify page is actively mounted.
  // Skip redundant polling when native Spotify playback is already polled by Engine.
  let tick = 0
  const timer = setInterval(() => {
    if (!owner && !pages) return
    if (usePlayer.getState().current?.service === 'spotify') return
    tick++
    const { owner: isOwner, playing } = useSpotify.getState()
    if ((isOwner && playing) || tick % 3 === 0) void spotifyStatus().catch(() => {})
  }, 2000)
  return () => { off(); clearInterval(timer); clearTimeout(refreshSoon) }
}
