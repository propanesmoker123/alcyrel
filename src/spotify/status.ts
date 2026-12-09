import type { RepeatMode } from '../player/queue'

/** What Spotify's own bottom bar shows: display fields only, read from the web player. */
export interface SpotifyTrack {
  trackId?: string
  title: string
  artist: string
  album: string
  cover?: string
  coverLarge?: string
  /** seconds at `SpotifyLive.at` */
  position: number
  duration: number
  /** seconds buffered ahead on the active media element */
  buffered?: number
  liked: boolean | null
  shuffle: boolean
  repeat: RepeatMode
  /** 0..1, null when the volume slider is not on the page */
  volume: number | null
}

export interface SpotifyStatus {
  open: boolean
  phase?: 'ready' | 'login' | 'region' | 'loading'
  title?: string
  enabled?: boolean
  removed?: number
  intercepted?: number
  unsupported?: number
  drm?: boolean | null
  playing?: boolean | null
  loginOpen?: boolean
  /** Whether the web player shows a signed-in account; null while it cannot tell. */
  account?: 'in' | 'out' | null
  /** 'page' when confirmed by DOM/token, 'cookie' when inferred solely from WebView2 sp_dc. */
  accountSource?: 'page' | 'cookie' | null
  nowPlaying?: SpotifyTrack | null
}

export interface SpotifyBounds { x: number; y: number; width: number; height: number }
export type SpotifyAction = 'toggle' | 'play' | 'pause' | 'next' | 'previous' | 'reload' | 'shuffle' | 'repeat' | 'mute' | 'like' | 'seek' | 'volume'

export const SPOTIFY_FILTER_KEY = 'spotify-filter'
export const DEFAULT_SPOTIFY_RUNTIME = { enabled: true }

export function readSpotifyStatus(raw: unknown, fallbackEnabled = true) {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const phase: SpotifyStatus['phase'] =
    r.phase === 'ready' || r.phase === 'login' || r.phase === 'region' || r.phase === 'loading' ? r.phase : 'loading'
  const account: SpotifyStatus['account'] = r.account === 'in' || r.account === 'out' ? r.account : null
  const accountSource: SpotifyStatus['accountSource'] =
    r.accountSource === 'page' || r.accountSource === 'cookie' ? r.accountSource : null
  return {
    open: r.open === true,
    phase,
    account,
    accountSource,
    enabled: typeof r.enabled === 'boolean' ? r.enabled : fallbackEnabled,
    loginOpen: r.loginOpen === true,
    drm: typeof r.drm === 'boolean' ? r.drm : null,
    patchedCount: Number(r.removed) || 0,
  }
}

export function isSpotifySignedOut(error: unknown): boolean {
  const msg = typeof error === 'string' ? error : error instanceof Error ? error.message : ''
  return /SIGNED_OUT/i.test(msg)
}

export function spotifyError(error: unknown): string {
  if (isSpotifySignedOut(error)) return 'Сессия Spotify закончилась — войдите в аккаунт снова'
  return typeof error === 'string' ? error : error instanceof Error ? error.message : 'Spotify не ответил. Попробуйте обновить страницу.'
}
