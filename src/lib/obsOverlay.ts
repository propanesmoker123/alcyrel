import { create } from 'zustand'
import { onSpeedChange, useEqualizer } from '../player/equalizer'
import { usePlayer } from '../player/store'
import { spotifyPosition, useSpotify, type SpotifyTrack } from '../spotify/runtime'
import { isLocalTrack, serviceOf, type ServiceId, type Track } from '../vk/models'
import { parseCssRgb } from './color'
import {
  DEFAULT_OBS_OVERLAY,
  OBS_DEFAULT_ACCENT,
  OBS_DEFAULT_PORT,
  OBS_DISPLAY_MODES,
  OBS_MAX_HIDE_ON_PAUSE_SEC,
  OBS_MAX_PORT,
  OBS_MIN_PORT,
  OBS_OVERLAY_STYLES,
  obsOverlayUrls,
  obsRecommendedSize,
  sanitizeObsOverlaySettings,
  type ObsDisplayMode,
  type ObsOverlaySettings,
  type ObsOverlayStyle,
} from './obsOverlayConfig'
import { useSettings } from './settings'
import { invoke, isTauri } from './tauri'

export {
  DEFAULT_OBS_OVERLAY,
  OBS_DEFAULT_ACCENT,
  OBS_DEFAULT_PORT,
  OBS_DISPLAY_MODES,
  OBS_MAX_HIDE_ON_PAUSE_SEC,
  OBS_MAX_PORT,
  OBS_MIN_PORT,
  OBS_OVERLAY_STYLES,
  obsOverlayUrls,
  obsRecommendedSize,
  sanitizeObsOverlaySettings,
  type ObsDisplayMode,
  type ObsOverlaySettings,
  type ObsOverlayStyle,
}

export interface ObsOverlayStatus {
  enabled: boolean
  running: boolean
  port: number
  url: string
  jsonUrl: string
  txtUrl: string
  error: string | null
}

export interface ObsTrackUpdate {
  title: string
  artist: string
  service: string
  serviceName: string
  coverUrl: string | null
  coverUrls: string[]
  accent: string
  durationSec: number
  positionSec: number
  playbackRate: number
  playing: boolean
}

export interface ObsPlaybackState {
  playing?: boolean
  isPlaying?: boolean
  position: number
  duration?: number
  playbackRate?: number
  accent?: string | null
}

const DEBOUNCE_MS = 150
const SEEK_JUMP_THRESHOLD_SEC = 2
const MAX_COVER_URL_LEN = 2048
const SPOTIFY_GREEN = '#1ed760'

const SERVICE_NAMES: Record<ServiceId, string> = {
  vk: 'VK Музыка',
  sc: 'SoundCloud',
  spotify: 'Spotify',
  youtube: 'YouTube',
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

function toHex2(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')
}

export function resolveAccentHex(raw?: string | null, fallback = OBS_DEFAULT_ACCENT): string {
  if (typeof raw === 'string') {
    const rgb = parseCssRgb(raw)
    if (rgb) return `#${toHex2(rgb.r)}${toHex2(rgb.g)}${toHex2(rgb.b)}`
  }
  const fb = parseCssRgb(fallback)
  return fb ? `#${toHex2(fb.r)}${toHex2(fb.g)}${toHex2(fb.b)}` : OBS_DEFAULT_ACCENT
}

export function hexToRgbCsv(hex: string): string {
  const rgb = parseCssRgb(resolveAccentHex(hex))
  return rgb ? `${rgb.r}, ${rgb.g}, ${rgb.b}` : '168, 85, 247'
}

export function currentObsAccentHex(service?: string): string {
  const fixed = useSettings.getState().accent
  if (fixed && fixed !== 'auto') return resolveAccentHex(fixed)
  if (service === 'spotify') return SPOTIFY_GREEN
  if (typeof document !== 'undefined') {
    const cssVar = document.documentElement?.style?.getPropertyValue('--accent')?.trim()
    if (cssVar) return resolveAccentHex(cssVar)
  }
  return OBS_DEFAULT_ACCENT
}

const LOCAL_COVER_RE = /^(?:http:\/\/ytstream\.localhost|ytstream:\/\/localhost)\/local\/cover\/[0-9a-f]{64}(?:\?.*)?$/i

function isValidLocalCoverUrl(raw: string): boolean {
  return raw.length <= MAX_COVER_URL_LEN && !/[\s\u0000-\u001f\u007f]/.test(raw) && LOCAL_COVER_RE.test(raw)
}

function publicHttpsCoverUrl(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_COVER_URL_LEN) return null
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

function collectObsCoverUrls(candidates: Array<string | null | undefined>, allowLocal: boolean): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (!candidate) continue
    const trimmed = candidate.trim()
    if (!trimmed) continue
    const accepted = allowLocal && isValidLocalCoverUrl(trimmed) ? trimmed : publicHttpsCoverUrl(trimmed)
    if (accepted && !seen.has(accepted)) {
      seen.add(accepted)
      out.push(accepted)
    }
  }
  return out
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

function clampObsRate(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 1
  return Math.min(3, Math.max(0.25, raw))
}

export function buildObsTrackUpdate(
  track: Track | null | undefined,
  state: ObsPlaybackState,
): ObsTrackUpdate | null {
  if (!track) return null
  const title = track.title.trim()
  if (!title) return null

  const local = isLocalTrack(track)
  const baseService = serviceOf(track)
  const service = local ? 'local' : baseService
  const serviceName = local ? 'Локальный' : SERVICE_NAMES[baseService]
  const coverUrls = collectObsCoverUrls([track.cover?.l, track.cover?.m, track.cover?.s], local)
  const coverUrl = coverUrls[0] ?? null

  const durationSec = track.isLive ? 0 : safeDuration(state.duration, track.duration)
  const positionSec = safePosition(state.position, durationSec)
  const speedApplies = local || (baseService !== 'youtube' && baseService !== 'spotify')
  const playbackRate = speedApplies ? clampObsRate(state.playbackRate) : 1
  const playing = Boolean(state.playing ?? state.isPlaying)
  const accent = state.accent !== undefined ? resolveAccentHex(state.accent) : currentObsAccentHex(service)

  return {
    title,
    artist: track.artist.trim(),
    service,
    serviceName,
    coverUrl,
    coverUrls,
    accent,
    durationSec,
    positionSec,
    playbackRate,
    playing,
  }
}

export function buildSpotifyObsTrackUpdate(
  track: SpotifyTrack | null | undefined,
  playing: boolean,
  position: number,
  accent?: string | null,
): ObsTrackUpdate | null {
  if (!track) return null
  const title = track.title.trim()
  if (!title) return null

  const durationSec = safeDuration(track.duration)
  const positionSec = safePosition(position, durationSec)
  const coverUrls = collectObsCoverUrls([track.coverLarge, track.cover], false)
  const coverUrl = coverUrls[0] ?? null

  return {
    title,
    artist: track.artist.trim(),
    service: 'spotify',
    serviceName: SERVICE_NAMES.spotify,
    coverUrl,
    coverUrls,
    accent: accent !== undefined ? resolveAccentHex(accent) : currentObsAccentHex('spotify'),
    durationSec,
    positionSec,
    playbackRate: 1,
    playing,
  }
}

export function idleObsTrackUpdate(accent?: string): ObsTrackUpdate {
  return {
    title: '',
    artist: '',
    service: '',
    serviceName: '',
    coverUrl: null,
    coverUrls: [],
    accent: accent !== undefined ? resolveAccentHex(accent) : currentObsAccentHex(),
    durationSec: 0,
    positionSec: 0,
    playbackRate: 1,
    playing: false,
  }
}

function defaultStatus(port = OBS_DEFAULT_PORT): ObsOverlayStatus {
  return {
    enabled: false,
    running: false,
    port,
    ...obsOverlayUrls(port),
    error: null,
  }
}

function isValidStatus(v: unknown): v is ObsOverlayStatus {
  if (!isObj(v)) return false
  return (
    typeof v.enabled === 'boolean' &&
    typeof v.running === 'boolean' &&
    typeof v.port === 'number' &&
    typeof v.url === 'string' &&
    typeof v.jsonUrl === 'string' &&
    typeof v.txtUrl === 'string'
  )
}

export const useObsOverlayStatus = create<ObsOverlayStatus>(() => defaultStatus())

let statusSeq = 0

export async function getObsOverlayStatus(): Promise<ObsOverlayStatus> {
  if (!isTauri()) return useObsOverlayStatus.getState()
  const mySeq = ++statusSeq
  try {
    const res = await invoke<ObsOverlayStatus>('obs_overlay_status')
    if (isValidStatus(res)) {
      if (mySeq === statusSeq) useObsOverlayStatus.setState(res)
      return res
    }
  } catch {
    // Keep existing store state when IPC fails.
  }
  return useObsOverlayStatus.getState()
}

export async function configureObsOverlay(config: ObsOverlaySettings): Promise<ObsOverlayStatus> {
  const clean = sanitizeObsOverlaySettings(config)
  const mySeq = ++statusSeq
  if (!isTauri()) {
    const fallback: ObsOverlayStatus = {
      enabled: clean.enabled,
      running: false,
      port: clean.port,
      ...obsOverlayUrls(clean.port),
      error: null,
    }
    if (mySeq === statusSeq) useObsOverlayStatus.setState(fallback)
    return fallback
  }
  try {
    const res = await invoke<ObsOverlayStatus>('obs_overlay_configure', { config: clean })
    if (isValidStatus(res)) {
      if (mySeq === statusSeq) useObsOverlayStatus.setState(res)
      return res
    }
  } catch (e) {
    const failed: ObsOverlayStatus = {
      enabled: clean.enabled,
      running: false,
      port: clean.port,
      ...obsOverlayUrls(clean.port),
      error: e instanceof Error ? e.message : String(e),
    }
    if (mySeq === statusSeq) useObsOverlayStatus.setState(failed)
    return failed
  }
  return useObsOverlayStatus.getState()
}

interface SyncSnapshot {
  key: string
  payload: ObsTrackUpdate
}

interface SyncAnchor {
  key: string
  payload: ObsTrackUpdate
  at: number
}

function currentTrackSnapshot(prevAnchor: SyncAnchor | null): { snapshot: SyncSnapshot; holdForLoad: boolean } {
  const sp = useSpotify.getState()
  if (sp.owner) {
    if (!sp.track) {
      // Hold previous Spotify track during brief track transitions/ads while Spotify still owns playback.
      const hadSpotify = Boolean(prevAnchor?.payload.service === 'spotify' && prevAnchor.payload.title)
      return { snapshot: { key: '', payload: idleObsTrackUpdate() }, holdForLoad: hadSpotify }
    }
    const payload = buildSpotifyObsTrackUpdate(sp.track, sp.playing, spotifyPosition(sp))
    if (!payload) {
      return { snapshot: { key: '', payload: idleObsTrackUpdate() }, holdForLoad: false }
    }
    const key = `spotify:${sp.track.trackId ?? ''}:${payload.title}\u0000${payload.artist}`
    return { snapshot: { key, payload }, holdForLoad: false }
  }

  const player = usePlayer.getState()
  if (!player.current) {
    return { snapshot: { key: '', payload: idleObsTrackUpdate() }, holdForLoad: false }
  }
  if (player.isLoading && !player.isPlaying) {
    return { snapshot: { key: '', payload: idleObsTrackUpdate() }, holdForLoad: true }
  }

  const payload = buildObsTrackUpdate(player.current, {
    playing: player.isPlaying,
    position: player.position,
    duration: player.duration,
    playbackRate: useEqualizer.getState().playbackRate,
  })
  if (!payload) {
    return { snapshot: { key: '', payload: idleObsTrackUpdate() }, holdForLoad: false }
  }
  return { snapshot: { key: player.current.key, payload }, holdForLoad: false }
}

function sameList(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function needsTrackSync(prev: SyncAnchor | null, next: SyncSnapshot, now: number): boolean {
  if (!prev) return true
  if (prev.key !== next.key) return true
  const a = prev.payload
  const b = next.payload
  if (
    a.playing !== b.playing ||
    a.title !== b.title ||
    a.artist !== b.artist ||
    a.service !== b.service ||
    a.serviceName !== b.serviceName ||
    a.coverUrl !== b.coverUrl ||
    !sameList(a.coverUrls, b.coverUrls) ||
    a.accent !== b.accent ||
    Math.abs(a.playbackRate - b.playbackRate) > 0.005 ||
    Math.abs(a.durationSec - b.durationSec) > 0.5
  ) {
    return true
  }
  const expectedPos = a.positionSec + (a.playing ? (Math.max(0, now - prev.at) / 1000) * a.playbackRate : 0)
  return Math.abs(b.positionSec - expectedPos) > SEEK_JUMP_THRESHOLD_SEC
}

function configEqual(a: ObsOverlaySettings, b: ObsOverlaySettings): boolean {
  return (
    a.enabled === b.enabled &&
    a.port === b.port &&
    a.style === b.style &&
    a.displayMode === b.displayMode &&
    a.showPlatform === b.showPlatform &&
    a.showBrand === b.showBrand &&
    a.hideOnPauseSec === b.hideOnPauseSec
  )
}

/**
 * Synchronizes OBS overlay settings and live playback state to the Rust loopback server.
 * Accepts `getSettings` / `subscribeSettings` so it stays decoupled from the settings schema.
 */
export function startObsOverlaySync(
  getSettings: () => ObsOverlaySettings,
  subscribeSettings: (fn: (next: ObsOverlaySettings, prev: ObsOverlaySettings) => void) => () => void,
): () => void {
  if (!isTauri()) return () => {}

  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let spotifyHoldTimer: ReturnType<typeof setTimeout> | undefined
  let anchor: SyncAnchor | null = null
  let pendingAnchor: SyncAnchor | null = null
  let cfgSeq = 0
  let lastConfigured: ObsOverlaySettings | null = null
  const SPOTIFY_HOLD_MS = 4000

  const cancelSpotifyHold = () => {
    if (spotifyHoldTimer !== undefined) {
      clearTimeout(spotifyHoldTimer)
      spotifyHoldTimer = undefined
    }
  }

  const cancelPending = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    pendingAnchor = null
  }

  const pushTrackNow = (force = false, allowHold = true) => {
    cancelPending()
    if (stopped) return
    const cfg = sanitizeObsOverlaySettings(getSettings())
    if (!cfg.enabled) return
    const { snapshot, holdForLoad } = currentTrackSnapshot(anchor)
    if (allowHold && holdForLoad) {
      if (useSpotify.getState().owner && !useSpotify.getState().track && spotifyHoldTimer === undefined) {
        spotifyHoldTimer = setTimeout(() => {
          spotifyHoldTimer = undefined
          pushTrackNow(false, false)
        }, SPOTIFY_HOLD_MS)
      }
      return
    }
    cancelSpotifyHold()
    const now = Date.now()
    if (!force && !needsTrackSync(anchor, snapshot, now)) return
    anchor = { key: snapshot.key, payload: snapshot.payload, at: now }
    void invoke('obs_overlay_update', { update: snapshot.payload }).catch(() => {})
  }

  const scheduleTrack = () => {
    if (stopped) return
    const cfg = sanitizeObsOverlaySettings(getSettings())
    if (!cfg.enabled) {
      cancelPending()
      cancelSpotifyHold()
      return
    }
    const { snapshot, holdForLoad } = currentTrackSnapshot(anchor)
    if (holdForLoad) {
      if (useSpotify.getState().owner && !useSpotify.getState().track && spotifyHoldTimer === undefined) {
        spotifyHoldTimer = setTimeout(() => {
          spotifyHoldTimer = undefined
          pushTrackNow(false, false)
        }, SPOTIFY_HOLD_MS)
      }
      return
    }
    cancelSpotifyHold()
    const now = Date.now()
    if (!needsTrackSync(anchor, snapshot, now)) {
      cancelPending()
      return
    }
    if (timer !== undefined && pendingAnchor && !needsTrackSync(pendingAnchor, snapshot, now)) {
      return
    }
    cancelPending()
    pendingAnchor = { key: snapshot.key, payload: snapshot.payload, at: now }
    timer = setTimeout(() => {
      timer = undefined
      pendingAnchor = null
      pushTrackNow(false)
    }, DEBOUNCE_MS)
  }

  const applyConfig = (raw: ObsOverlaySettings, force = false) => {
    const next = sanitizeObsOverlaySettings(raw)
    if (!force && lastConfigured && configEqual(lastConfigured, next)) return
    const wasEnabled = lastConfigured?.enabled ?? false
    lastConfigured = next

    if (!next.enabled) {
      cancelPending()
      cancelSpotifyHold()
      anchor = null
      if (!wasEnabled && !force) return
    }

    const seq = ++cfgSeq
    void configureObsOverlay(next).then((status) => {
      if (stopped || seq !== cfgSeq) return
      useObsOverlayStatus.setState(status)
      if (next.enabled && status.running) {
        pushTrackNow(true)
      }
    })
  }

  const unsubObs = subscribeSettings((next, prev) => {
    const cleanNext = sanitizeObsOverlaySettings(next)
    const cleanPrev = sanitizeObsOverlaySettings(prev)
    if (!configEqual(cleanNext, cleanPrev)) {
      applyConfig(cleanNext)
    }
  })

  const unsubPlayer = usePlayer.subscribe(() => {
    if (!useSpotify.getState().owner) scheduleTrack()
  })

  const unsubSpotify = useSpotify.subscribe((sp, prev) => {
    if (sp.owner !== prev.owner || sp.owner) scheduleTrack()
  })

  const unsubSpeed = onSpeedChange(() => {
    if (!useSpotify.getState().owner) scheduleTrack()
  })

  const unsubAccentSetting = useSettings.subscribe((s, prev) => {
    if (s.accent !== prev.accent) scheduleTrack()
  })

  let accentObserver: MutationObserver | null = null
  if (typeof document !== 'undefined' && typeof MutationObserver !== 'undefined' && document.documentElement) {
    let lastCssAccent = document.documentElement.style.getPropertyValue('--accent').trim()
    accentObserver = new MutationObserver(() => {
      const nextAccent = document.documentElement.style.getPropertyValue('--accent').trim()
      if (nextAccent !== lastCssAccent) {
        lastCssAccent = nextAccent
        scheduleTrack()
      }
    })
    accentObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] })
  }

  const initial = sanitizeObsOverlaySettings(getSettings())
  lastConfigured = initial
  if (initial.enabled) {
    applyConfig(initial, true)
  }

  return () => {
    stopped = true
    cancelPending()
    cancelSpotifyHold()
    unsubObs()
    unsubPlayer()
    unsubSpotify()
    unsubSpeed()
    unsubAccentSetting()
    accentObserver?.disconnect()
  }
}
