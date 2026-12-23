import type { RepeatMode } from '../player/queue'
import type { ServiceId } from '../vk/models'

/** Event names shared by the main window, the island and Rust. */
export const EV = {
  /** Rust → main: the native window is shown and not minimized. */
  windowVisibility: 'window:visibility',
  playerState: 'player:state',
  playerCommand: 'player:command',
  requestState: 'player:request-state',
  islandHover: 'island:hover',
  islandSettings: 'island:settings',
  islandSet: 'island:set',
  /** Waveform of the current track for the island (main → island). */
  islandWave: 'island:wave',
  /** Custom system tray menu opened by Rust (`{ anchor: 'top' | 'bottom' }`). */
  trayOpen: 'tray:open',
  /** Quick search window (Ctrl+Alt+F): shown by Rust, which then sends this to it. */
  quickOpen: 'quick:open',
  /** quick search → main: the query typed so far */
  quickQuery: 'quick:query',
  /** main → quick search: what was found for that query */
  quickResults: 'quick:results',
  /** quick search → main: play a found track now or right after the current one */
  quickPlay: 'quick:play',
  /** Rust → main: browser returned to Alcyrel via `nocturne://auth/...`. */
  authReturned: 'auth:returned',
  /** Rust → main: app deep link (`nocturne://album?code=...`, `nocturne://link?code=...`). */
  deepLink: 'deep:link',
  /** Rust → main: graceful quit request; main flushes persisted state and calls `app_quit_ready`. */
  appBeforeQuit: 'app:before-quit',
  /** Rust → main: tray button requests opening quick search through main's auth/preload guard. */
  trayOpenSearch: 'tray:open-search',
  sessionReady: 'session:ready',
  sessionLoggedOut: 'session:logged-out',
  /** VK login window was closed by the user before finishing sign-in. */
  sessionLoginClosed: 'session:login-closed',
  /** VK keeps asking to try again (or the network is down): the app retries for a few minutes. */
  sessionBusy: 'session:busy',
  /** System browser returned a VK ID authorization code for the active sign-in attempt. */
  sessionBrowserReturned: 'session:browser-returned',
  /** Rust → main: the SoundCloud status changed (`{ state, user }`). */
  scStatus: 'sc:status',
  /** Rust → main: a SoundCloud sign-in ended without a key (`{ message, cancelled }`). */
  scLoginFailed: 'sc:login-failed',
  scLoginGuidance: 'sc:login-guidance',
  scBrowserReturned: 'sc:browser-returned',
  /** Rust → main: SoundCloud in-app Google sign-in handoff lifecycle. */
  scBrowserHandoff: 'sc:browser-handoff',
  /** System browser returned a Spotify authorization code for the active sign-in attempt. */
  spotifyBrowserReturned: 'spotify:browser-returned',
  /** Rust → main: Spotify in-app Google sign-in handoff lifecycle. */
  spotifyBrowserHandoff: 'spotify:browser-handoff',
} as const

export interface IslandTrack {
  key: string
  service?: ServiceId
  title: string
  artist: string
  cover?: string
  coverLarge?: string
  explicit: boolean
  liked: boolean
  duration: number
}

export interface IslandWave {
  key: string | null
  peaks: number[] | null
  /** The user's waveform colour, or null to follow the accent. */
  color: string | null
}

export interface PlayerSnapshot {
  lowPower?: boolean
  track: IslandTrack | null
  isPlaying: boolean
  isLoading: boolean
  /** seconds at `at` (ms epoch); receivers interpolate while playing */
  position: number
  at: number
  duration: number
  volume: number
  muted: boolean
  shuffle: boolean
  repeat: RepeatMode
  accent: string | null
  /** Listening together: the island shows who leads or how many follow. */
  together: { role: 'host' | 'listener'; listeners: number; hostName: string | null } | null
}

export type PlayerCommand =
  | { type: 'toggle' | 'play' | 'pause' | 'next' | 'prev' | 'toggleShuffle' | 'cycleRepeat' | 'toggleLike' | 'toggleMute' | 'showWindow' }
  | { type: 'seek' | 'seekBy' | 'volume' | 'volumeBy'; value: number }

/** A found track as the quick search window gets it: display fields only, no stream links or access keys. */
export interface QuickTrack {
  key: string
  title: string
  subtitle?: string
  artist: string
  cover?: string
  duration: number
  explicit: boolean
  playable: boolean
}

export interface QuickQuery {
  /** Grows with every keystroke; answers to older queries are dropped. */
  seq: number
  q: string
  /** Optional platform override switched inside Quick Search (via Tab / chips). */
  service?: ServiceId
}

export interface QuickResults {
  lowPower?: boolean
  seq: number
  own: QuickTrack[]
  others: QuickTrack[]
  /** Active service whose catalog was searched. */
  service?: ServiceId
  /** Services ready to search right now in Quick Search. */
  availableServices?: ServiceId[]
  /** True while SoundCloud likes beyond the first cursor page are still loading into the shared cache. */
  ownPartial?: boolean
  /** Still waiting for the library or VK. */
  loading: boolean
  error: string | null
  accent: string | null
  /** The current track (marked in the list) and whether it is playing or paused. */
  playingKey: string | null
  playing: boolean
}

export interface QuickPlay {
  key: string
  /** Put it right after the current track instead of playing it now. */
  next: boolean
}
