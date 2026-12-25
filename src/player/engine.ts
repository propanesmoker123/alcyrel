import type Hls from 'hls.js'
import type { ErrorData } from 'hls.js'
import { journal } from '../lib/journal'
import { invoke, isTauri } from '../lib/tauri'
import {
  attachAudioToEqualizer,
  detachAudioFromEqualizer,
  measureVolume,
  resetNormalization,
  isAudioCapturedByEq,
  resumeEqualizerContext,
  suspendEqualizerContext,
  useEqualizer,
  type EqMode,
} from './equalizer'
import { volumeToGain } from './logic'
import { takePreloadedBlobUrl } from './preload'
import { TauriLoader } from './tauriLoader'
import { clearWaveformCapture } from './waveform'
import { drmConfig, type ScPlaybackSource } from '../sc/playback'

type HlsConstructor = typeof Hls
let hlsCtor: HlsConstructor | null = null
let hlsLoadPromise: Promise<HlsConstructor | null> | null = null

function loadHls(): Promise<HlsConstructor | null> {
  if (hlsCtor) return Promise.resolve(hlsCtor)
  if (!hlsLoadPromise) {
    hlsLoadPromise = import('hls.js')
      .then((m) => {
        hlsCtor = m.default
        return hlsCtor
      })
      .catch(() => null)
  }
  return hlsLoadPromise
}

// Warm up hls.js asynchronously in a separate chunk so engine-*.js stays small while keeping
// HLS ready by the time playback begins.
void loadHls()

export interface StreamOptions extends Pick<ScPlaybackSource, 'drm' | 'waveformUrl'> {
  rawUrl?: string
  spotifyContextUri?: string
  spotifyAlbumId?: string
  spotifyUid?: string
  spotifyTitle?: string
  spotifyDuration?: number
}
export interface EngineSource extends Pick<ScPlaybackSource, 'drm' | 'waveformUrl'> {
  url: string
  rawUrl?: string
  hls: Hls | null
  getDuration?: () => number
}

export type EngineEvent = 'time' | 'state' | 'ended' | 'error' | 'loading' | 'buffered'

export interface YtWebviewCaptionTrack {
  languageCode: string
  name: string
}

export interface YtWebviewMeta {
  ready: boolean
  frameReady: boolean
  videoId: string
  quality: string
  qualities: string[]
  captionTracks: YtWebviewCaptionTrack[]
  videoWidth: number
  videoHeight: number
  isLive: boolean
  adPlaying: boolean
}

interface RawYtWebviewState {
  bridgeInstance?: string
  configured?: boolean
  ready?: boolean
  frameReady?: boolean
  videoId?: string
  requestedVideoId?: string
  playing?: boolean
  paused?: boolean
  buffering?: boolean
  ended?: boolean
  position?: number
  duration?: number
  buffered?: number
  isLive?: boolean
  quality?: string
  qualities?: string[]
  captionTracks?: YtWebviewCaptionTrack[]
  videoWidth?: number
  videoHeight?: number
  adPlaying?: boolean
  autoplayBlocked?: boolean
  error?: string
  errorStatus?: string
  lastPointerAt?: number
  userToggleSeq?: number
  lastUserToggle?: string
  userFullscreenSeq?: number
  userEscapeSeq?: number
  userMuteSeq?: number
}

function emptyYtWebviewMeta(videoId = ''): YtWebviewMeta {
  return {
    ready: false,
    frameReady: false,
    videoId,
    quality: '',
    qualities: [],
    captionTracks: [],
    videoWidth: 0,
    videoHeight: 0,
    isLive: false,
    adPlaying: false,
  }
}

type Listener = () => void
type AudioLoad = { autoplay: boolean; ready: boolean; pendingSeek?: number | null }
const SPOTIFY_START_TIMEOUT_MS = 25_000
const YT_WEBVIEW_START_TIMEOUT_MS = 28_000
const CORS_STREAM_RE = /^(?:http:\/\/ytstream\.localhost\/|ytstream:\/\/)/i

/** Owns the single <audio> element and the hls.js instance for the current stream. */
class Engine {
  audio: HTMLAudioElement
  private audioLoad: AudioLoad | null = null
  private hls: Hls | null = null
  private listeners = new Map<EngineEvent, Set<Listener>>()
  private recovered = false
  private fullBufferEmitted = false
  private objectUrl: string | null = null
  private baseVolume = 0.8
  private sleepGain = 1
  private normalizeVolume = false
  setNormalization(on: boolean) {
    this.normalizeVolume = on
    if (!on) resetNormalization()
  }
  private trimGain = 1
  private get outputGain() {
    return volumeToGain(this.baseVolume) * this.sleepGain * this.trimGain
  }

  /** Temporary and source-specific gains never change the user's volume slider. */
  setSleepGain(value: number) {
    this.sleepGain = Math.max(0, Math.min(1, value))
    this.setVolume(this.baseVolume, this.isMuted)
  }

  setTrimDb(db: number) {
    const next = 10 ** (Math.max(-12, Math.min(0, db)) / 20)
    if (this.trimGain === next) return
    this.trimGain = next
    this.setVolume(this.baseVolume, this.isMuted)
  }

  private isMuted = false
  private rate = 1
  private keepPitch = true
  private preFadeFactor = 1
  private fadingOut: { audio: HTMLAudioElement; hls: Hls | null; objectUrl: string | null; startVolume: number } | null = null
  private fadeTimer: ReturnType<typeof setInterval> | null = null
  private fadeWaitCleanup: (() => void) | null = null
  private pendingCrossfadeSec = 0
  private audioSeekAt = 0
  private audioSeekTarget: number | null = null
  private audioSeekSrc = ''
  private audioSeekTimer: ReturnType<typeof setTimeout> | null = null
  private audioSeekingPending = false
  private spotifyTrackId: string | null = null
  private spotifyContextUri: string | undefined = undefined
  private spotifyAlbumId: string | undefined = undefined
  private spotifyUid: string | undefined = undefined
  private spotifyExpectedTitle = ''
  private spotifyExpectedDuration = 0
  private spotifyStartAt = 0
  private spotifySwitchFromId: string | null = null
  private spotifySwitchFromPos = 0
  private spotifySawAd = false
  private spotifyAdStartedAt = 0
  private spotifyAdRetriedAt = 0
  private spotifyPostAdGraceAt = 0
  private spotifyAdRestarts = 0
  private spotifyMediaErrRecovered = false
  private spotifyRetriedWithContext = false
  private spotifyMismatchLogged = false
  private spotifyLastLoggedErr = ''
  private spotifyPos = 0
  private spotifyDur = 0
  private spotifyBuffered = 0
  private spotifyPlaying = false
  private spotifyWaiting = false
  private spotifyStarted = false
  private spotifyConfirmedPlaying = false
  private spotifyUserPaused = false
  private spotifyUnexpectedPauseCount = 0
  private spotifyAutoResumeTried = false
  private spotifyLastPlaybackErr = ''
  private spotifyPlayGen = 0
  private spotifyActualId: string | null = null
  private spotifyPlayStartedAt = 0
  private spotifyLastPollAt = 0
  private spotifyEndStallAt = 0
  private spotifyEndStallPos = -1
  private spotifySeekTarget: number | null = null
  private spotifySeekBackward = false
  private spotifySeekAt = 0
  private spotifyLastTickAt = 0
  seekSerial = 0
  private spotifyPoll: ReturnType<typeof setInterval> | null = null
  private spotifyTick: ReturnType<typeof setInterval> | null = null
  private spotifyVolumeTimer: ReturnType<typeof setTimeout> | null = null
  private spotifyLastVolumeSentAt = 0
  private spotifySeekTimer: ReturnType<typeof setTimeout> | null = null
  private spotifyLastSeekSentAt = 0
  private spotifyPolling: number | null = null
  private ytWebviewVideoId: string | null = null
  private ytWebviewLastMuted: boolean | null = null
  private ytWebviewPos = 0
  private ytWebviewDur = 0
  private ytWebviewBuffered = 0
  private ytWebviewPlaying = false
  private ytWebviewWaiting = false
  private ytWebviewStarted = false
  private ytWebviewConfirmedPlaying = false
  private ytWebviewUserPaused = false
  private ytWebviewPlayGen = 0
  private ytWebviewPlayStartedAt = 0
  private ytWebviewSeekTarget: number | null = null
  private ytWebviewSeekAt = 0
  private ytWebviewLastTickAt = 0
  private ytWebviewPoll: ReturnType<typeof setInterval> | null = null
  private ytWebviewTick: ReturnType<typeof setInterval> | null = null
  private ytWebviewVolumeTimer: ReturnType<typeof setTimeout> | null = null
  private ytWebviewLastVolumeSentAt = 0
  private ytWebviewSeekTimer: ReturnType<typeof setTimeout> | null = null
  private ytWebviewLastSeekSentAt = 0
  private ytWebviewPolling: number | null = null
  private ytWebviewAudioOnly = false
  private ytWebviewQualityPref = 'auto'
  private ytWebviewZoomFill = false
  private ytWebviewFullscreen = false
  private ytWebviewCaptionsOn = false
  private ytWebviewCaptionLang = ''
  private ytWebviewMeta: YtWebviewMeta = emptyYtWebviewMeta()
  private ytWebviewBridgeInstance = ''
  private ytWebviewLastPointerAt = 0
  private ytWebviewLastToggleSeq = 0
  private ytWebviewLastFullscreenSeq = 0
  private ytWebviewLastEscapeSeq = 0
  private ytWebviewLastMuteSeq = 0
  private currentEqMode: EqMode = 'ready'
  lastError = ''
  lastErrorKind: 'media' | 'blocked' | 'fatal' = 'media'
  /** Told about every new source, so the waveform can tap the same stream. */
  onSource: ((src: EngineSource) => void) | null = null
  /** Called when Spotify started playing a different track than requested (e.g. Free shuffle/pick cap). */
  onSpotifyMismatch: ((info: { requestedId: string; actualId: string }) => void) | null = null
  /** UI hooks for interactions captured inside the native YouTube WebView2 fallback player. */
  onYtWebviewActivity: (() => void) | null = null
  onYtWebviewFullscreenToggle: (() => void) | null = null
  onYtWebviewEscape: (() => void) | null = null
  onYtWebviewMuteToggle: (() => void) | null = null
  onYtWebviewUserToggle: ((playing: boolean) => void) | null = null

  constructor() {
    this.audio = this.createAudio()
  }

  private applyPlaybackRate(a: HTMLAudioElement) {
    a.defaultPlaybackRate = this.rate
    a.playbackRate = this.rate
    const pitchAudio = a as HTMLAudioElement & {
      preservesPitch?: boolean
      webkitPreservesPitch?: boolean
      mozPreservesPitch?: boolean
    }
    try {
      pitchAudio.preservesPitch = this.keepPitch
      if ('webkitPreservesPitch' in pitchAudio) pitchAudio.webkitPreservesPitch = this.keepPitch
      if ('mozPreservesPitch' in pitchAudio) pitchAudio.mozPreservesPitch = this.keepPitch
    } catch {
      /* ignore */
    }
  }

  private createAudio(): HTMLAudioElement {
    const a = new Audio()
    a.preload = 'auto'
    this.applyPlaybackRate(a)
    const active = () => this.audio === a && this.audioLoad !== null
    a.addEventListener('timeupdate', () => active() && this.emit('time'))
    a.addEventListener('durationchange', () => active() && this.emit('time'))
    a.addEventListener('progress', () => {
      if (!active()) return
      this.emit('time')
      this.maybeEmitBuffered()
    })
    a.addEventListener('canplaythrough', () => active() && this.maybeEmitBuffered())
    a.addEventListener('play', () => active() && this.emit('state'))
    a.addEventListener('pause', () => active() && this.emit('state'))
    a.addEventListener('seeking', () => {
      if (!active()) return
      if (this.audioSeekTarget !== null && a.src === this.audioSeekSrc) this.audioSeekingPending = true
    })
    a.addEventListener('seeked', () => {
      if (!active()) return
      this.audioSeekingPending = false
      this.emit('time')
    })
    a.addEventListener('playing', () => active() && this.emit('loading'))
    a.addEventListener('waiting', () => active() && this.emit('loading'))
    a.addEventListener('canplay', () => active() && this.emit('loading'))
    a.addEventListener('ended', () => {
      if (active() && a.ended) {
        suspendEqualizerContext(1500)
        this.emit('ended')
      }
    })
    a.addEventListener('error', () => {
      if (active() && !this.hls && a.error) this.fail(a.error.message || 'media error')
    })
    return a
  }

  on(ev: EngineEvent, fn: Listener): () => void {
    let set = this.listeners.get(ev)
    if (!set) this.listeners.set(ev, (set = new Set()))
    set.add(fn)
    return () => set!.delete(fn)
  }

  private emit(ev: EngineEvent) {
    if (ev === 'time' && this.normalizeVolume && this.playing && !this.fadingOut &&
        !this.isMuted && this.sleepGain === 1 && !this.spotifyTrackId && !this.ytWebviewVideoId && isAudioCapturedByEq(this.audio)) {
      measureVolume(this.outputGain)
    }
    this.listeners.get(ev)?.forEach((fn) => fn())
  }

  private fail(message: string, kind: 'media' | 'blocked' | 'fatal' = 'media') {
    if (this.lastError) return
    this.lastError = message
    this.lastErrorKind = kind
    const mode = this.spotifyTrackId
      ? 'spotify'
      : this.ytWebviewVideoId
        ? 'yt-webview'
        : this.hls
          ? 'hls'
          : 'audio'
    const mediaDetail =
      mode === 'audio' || mode === 'hls'
        ? ` mediaErr=${this.audio.error?.code ?? 0} net=${this.audio.networkState} ready=${this.audio.readyState}`
        : ''
    journal('player', `fail(${kind}) mode=${mode}${mediaDetail}: ${message}`)
    this.emit('error')
  }

  private playAudio(load: AudioLoad) {
    if (!load.autoplay || !load.ready) return
    resumeEqualizerContext()
    const a = this.audio
    void a.play().catch((error: unknown) => {
      if (this.audioLoad !== load || !load.autoplay) return
      const name = error instanceof Error ? error.name : ''
      if (name === 'AbortError') return
      if (name === 'NotAllowedError') {
        load.autoplay = false
        this.fail('WebView blocked automatic playback', 'blocked')
      } else {
        this.fail(a.error?.message || name || 'media error')
      }
    })
  }

  private isBufferedAt(sec: number): boolean {
    const b = this.audio.buffered
    for (let i = 0; i < b.length; i++) {
      if (b.start(i) - 0.5 <= sec && sec <= b.end(i) + 0.5) return true
    }
    return false
  }

  private maybeEmitBuffered(force = false) {
    if (this.fullBufferEmitted) return
    if (this.spotifyTrackId) {
      const dur = this.spotifyDur
      if (dur <= 1) return
      const settled =
        this.spotifyBuffered >= dur - 1 ||
        (this.spotifyPlaying &&
          !this.spotifyWaiting &&
          (this.spotifyBuffered >= Math.min(dur - 1, this.spotifyPos + 8) ||
            (this.spotifyConfirmedPlaying && this.spotifyPos >= 2)))
      if (force || settled) {
        this.fullBufferEmitted = true
        this.emit('buffered')
      }
      return
    }
    if (this.ytWebviewVideoId) {
      const dur = this.ytWebviewDur
      if (dur <= 1) return
      const settled =
        this.ytWebviewBuffered >= dur - 1 ||
        (this.ytWebviewPlaying &&
          !this.ytWebviewWaiting &&
          (this.ytWebviewBuffered >= Math.min(dur - 1, this.ytWebviewPos + 8) ||
            (this.ytWebviewConfirmedPlaying && this.ytWebviewPos >= 2)))
      if (force || settled) {
        this.fullBufferEmitted = true
        this.emit('buffered')
      }
      return
    }
    const dur = this.duration
    if (dur <= 1) return
    if (force || this.buffered >= dur - 1) {
      this.fullBufferEmitted = true
      this.emit('buffered')
    }
  }

  setPreFade(factor: number) {
    const clamped = Math.min(1, Math.max(0.15, Number.isFinite(factor) ? factor : 1))
    if (Math.abs(clamped - this.preFadeFactor) < 1e-4) return
    this.preFadeFactor = clamped
    if (!this.fadeTimer && !this.fadingOut && !this.spotifyTrackId && !this.ytWebviewVideoId) {
      this.audio.volume = this.outputGain * this.preFadeFactor
    }
  }

  prepareCrossfade(seconds: number) {
    const clamped = Math.min(12, Math.max(0.5, seconds))
    if (!this.spotifyTrackId && !this.ytWebviewVideoId && !this.audio.paused && (this.audio.currentTime || 0) > 0) {
      this.pendingCrossfadeSec = clamped
    }
  }

  private stopCrossfade(restoreMainVolume = true) {
    if (this.fadeWaitCleanup) {
      this.fadeWaitCleanup()
      this.fadeWaitCleanup = null
    }
    if (this.fadeTimer) {
      clearInterval(this.fadeTimer)
      this.fadeTimer = null
    }
    this.pendingCrossfadeSec = 0
    this.preFadeFactor = 1
    if (this.fadingOut) {
      const old = this.fadingOut
      this.fadingOut = null
      old.audio.pause()
      detachAudioFromEqualizer(old.audio)
      if (old.hls) old.hls.destroy()
      if (old.objectUrl) URL.revokeObjectURL(old.objectUrl)
      old.audio.removeAttribute('src')
      old.audio.load()
    }
    if (restoreMainVolume) {
      this.audio.volume = this.outputGain
      this.audio.muted = this.isMuted
    }
  }

  private startCrossfadeRamp(fadeSec: number) {
    if (this.fadeWaitCleanup) {
      this.fadeWaitCleanup()
      this.fadeWaitCleanup = null
    }
    if (this.fadeTimer) {
      clearInterval(this.fadeTimer)
      this.fadeTimer = null
    }
    const fading = this.fadingOut
    if (!fading) {
      this.audio.volume = this.outputGain
      this.audio.muted = this.isMuted
      return
    }
    const startMs = Date.now()
    const totalMs = Math.max(200, fadeSec * 1000)
    const startOutVol = Math.max(0, fading.startVolume)
    const tick = () => {
      if (!this.fadingOut || this.fadingOut !== fading) {
        if (this.fadeTimer) {
          clearInterval(this.fadeTimer)
          this.fadeTimer = null
        }
        return
      }
      const p = Math.min(1, (Date.now() - startMs) / totalMs)
      // Hermite S-curve (zero slope at start and end) so incoming audio enters imperceptibly
      const smooth = p * p * (3 - 2 * p)
      const outCurve = (1 - p) * (1 - smooth)
      const targetGain = this.outputGain
      this.audio.volume = targetGain * smooth
      this.audio.muted = this.isMuted
      fading.audio.volume = Math.min(targetGain, startOutVol) * outCurve
      fading.audio.muted = this.isMuted
      if (p >= 1) {
        this.stopCrossfade(true)
      }
    }
    tick()
    this.fadeTimer = setInterval(tick, 32)
  }

  private scheduleCrossfadeWhenPlaying(fadeSec: number) {
    this.fadeWaitCleanup?.()
    const a = this.audio
    const outgoing = this.fadingOut
    if (!outgoing) return
    if (this.audioLoad?.ready && !a.paused && a.readyState >= 3) {
      this.startCrossfadeRamp(fadeSec)
      return
    }
    const begin = () => {
      if (this.audio === a && this.fadingOut === outgoing) this.startCrossfadeRamp(fadeSec)
    }
    const finish = () => {
      if (this.fadingOut === outgoing) this.stopCrossfade(true)
    }
    const cleanup = () => {
      a.removeEventListener?.('playing', begin)
      outgoing.audio.removeEventListener?.('ended', finish)
      if (this.fadeWaitCleanup === cleanup) this.fadeWaitCleanup = null
    }
    this.fadeWaitCleanup = cleanup
    a.addEventListener('playing', begin, { once: true })
    outgoing.audio.addEventListener('ended', finish, { once: true })
  }

  private teardown(keepSpotify = false, crossfadeSec = 0, keepYtWebview = false) {
    this.audioLoad = null
    if (this.spotifyPoll) {
      clearInterval(this.spotifyPoll)
      this.spotifyPoll = null
    }
    if (this.spotifyTick) {
      clearInterval(this.spotifyTick)
      this.spotifyTick = null
    }
    if (this.spotifyVolumeTimer) {
      clearTimeout(this.spotifyVolumeTimer)
      this.spotifyVolumeTimer = null
    }
    if (this.spotifySeekTimer) {
      clearTimeout(this.spotifySeekTimer)
      this.spotifySeekTimer = null
    }
    if (this.ytWebviewPoll) {
      clearInterval(this.ytWebviewPoll)
      this.ytWebviewPoll = null
    }
    if (this.ytWebviewTick) {
      clearInterval(this.ytWebviewTick)
      this.ytWebviewTick = null
    }
    if (this.ytWebviewVolumeTimer) {
      clearTimeout(this.ytWebviewVolumeTimer)
      this.ytWebviewVolumeTimer = null
    }
    if (this.ytWebviewSeekTimer) {
      clearTimeout(this.ytWebviewSeekTimer)
      this.ytWebviewSeekTimer = null
    }
    if (this.audioSeekTimer) {
      clearTimeout(this.audioSeekTimer)
      this.audioSeekTimer = null
    }
    if (this.spotifyTrackId && !keepSpotify && isTauri()) {
      void invoke('spotify_control', { action: 'pause', value: null }).catch(() => {})
    }
    if (this.ytWebviewVideoId && !keepYtWebview && isTauri()) {
      void invoke('yt_player_control', { action: 'stop', value: null }).catch(() => {})
      void invoke('yt_player_bounds', { x: 0, y: 0, width: 0, height: 0, visible: false }).catch(() => {})
    }

    const canCrossfade =
      crossfadeSec > 0 && !keepSpotify && !keepYtWebview && !this.spotifyTrackId && !this.ytWebviewVideoId && !this.audio.paused
    if (canCrossfade) {
      const currentVol = this.audio.volume || this.outputGain
      this.stopCrossfade(false)
      this.fadingOut = { audio: this.audio, hls: this.hls, objectUrl: this.objectUrl, startVolume: currentVol }
      this.hls = null
      this.objectUrl = null
      this.audio = this.createAudio()
      this.audio.muted = this.isMuted
      this.audio.volume = 0
    } else {
      this.stopCrossfade(false)
      if (this.objectUrl) {
        URL.revokeObjectURL(this.objectUrl)
        this.objectUrl = null
      }
    }

    this.fullBufferEmitted = false
    this.audioSeekAt = 0
    this.audioSeekTarget = null
    this.audioSeekingPending = false
    this.spotifyTrackId = null
    this.spotifyContextUri = undefined
    this.spotifyAlbumId = undefined
    this.spotifyUid = undefined
    this.spotifyExpectedTitle = ''
    this.spotifyExpectedDuration = 0
    this.spotifyStartAt = 0
    this.spotifySwitchFromId = null
    this.spotifySwitchFromPos = 0
    this.spotifySawAd = false
    this.spotifyAdStartedAt = 0
    this.spotifyAdRetriedAt = 0
    this.spotifyPostAdGraceAt = 0
    this.spotifyAdRestarts = 0
    this.spotifyMediaErrRecovered = false
    this.spotifyRetriedWithContext = false
    this.spotifyMismatchLogged = false
    this.spotifyLastLoggedErr = ''
    this.spotifyPos = 0
    this.spotifyDur = 0
    this.spotifyBuffered = 0
    this.spotifyPlaying = false
    this.spotifyWaiting = false
    this.spotifyStarted = false
    this.spotifyConfirmedPlaying = false
    this.spotifyUserPaused = false
    this.spotifyUnexpectedPauseCount = 0
    this.spotifyAutoResumeTried = false
    this.spotifyLastPlaybackErr = ''
    this.spotifyPlayGen += 1
    this.spotifyActualId = null
    this.spotifyPlayStartedAt = 0
    this.spotifyLastPollAt = 0
    this.spotifyEndStallAt = 0
    this.spotifyEndStallPos = -1
    this.spotifySeekTarget = null
    this.spotifySeekBackward = false
    this.spotifySeekAt = 0
    this.spotifyLastTickAt = 0
    this.spotifyPolling = null
    this.ytWebviewVideoId = null
    this.ytWebviewLastMuted = null
    this.ytWebviewPos = 0
    this.ytWebviewDur = 0
    this.ytWebviewBuffered = 0
    this.ytWebviewPlaying = false
    this.ytWebviewWaiting = false
    this.ytWebviewStarted = false
    this.ytWebviewConfirmedPlaying = false
    this.ytWebviewUserPaused = false
    this.ytWebviewPlayGen += 1
    this.ytWebviewPlayStartedAt = 0
    this.ytWebviewSeekTarget = null
    this.ytWebviewSeekAt = 0
    this.ytWebviewLastTickAt = 0
    this.ytWebviewPolling = null
    this.ytWebviewMeta = emptyYtWebviewMeta()
    if (!canCrossfade) {
      const hls = this.hls
      this.hls = null
      hls?.destroy()
      this.audio.removeAttribute('src')
      this.audio.load()
      this.audio.volume = this.outputGain
      this.audio.muted = this.isMuted
    }
  }

  private async startSpotifyTrack(id: string, startAt: number, preferContext = false) {
    if (!isTauri() || this.spotifyTrackId !== id) return
    const gen = ++this.spotifyPlayGen
    this.spotifyWaiting = true
    this.spotifyConfirmedPlaying = false
    this.spotifyUserPaused = false
    this.spotifyUnexpectedPauseCount = 0
    this.spotifyAutoResumeTried = false
    this.spotifyLastPlaybackErr = ''
    this.spotifyActualId = null
    this.spotifyPlayStartedAt = Date.now()
    this.spotifyLastTickAt = Date.now()
    this.spotifyEndStallAt = 0
    this.spotifyEndStallPos = -1
    const restartingFromLater = startAt === 0 && this.spotifyPos > 1.5
    if (restartingFromLater) this.spotifyPos = 0
    const hasSeekTarget = startAt > 0 || restartingFromLater
    this.spotifySeekTarget = hasSeekTarget ? startAt : null
    this.spotifySeekBackward = restartingFromLater || startAt < this.spotifyPos - 0.5
    this.spotifySeekAt = hasSeekTarget ? Date.now() : 0
    this.emit('loading')
    try {
      const res = await invoke<{ ok?: boolean }>('spotify_status', {
        request: {
          kind: 'play',
          id,
          startAt,
          volume: this.outputGain,
          muted: this.isMuted,
          ...(this.spotifyContextUri ? { contextUri: this.spotifyContextUri } : {}),
          ...(this.spotifyAlbumId ? { albumId: this.spotifyAlbumId } : {}),
          ...(this.spotifyUid ? { trackUid: this.spotifyUid } : {}),
          ...(preferContext ? { preferContext: true } : {}),
        },
      })
      if (this.spotifyTrackId !== id || this.spotifyPlayGen !== gen) {
        if (!this.spotifyTrackId || this.spotifyUserPaused) {
          void invoke('spotify_control', { action: 'pause', value: null }).catch(() => {})
        }
        return
      }
      if (res?.ok !== true) {
        this.failSpotify('Spotify не принял команду воспроизведения')
        return
      }
      this.spotifyPlaying = true
      this.spotifyStarted = true
      this.spotifyPlayStartedAt = Date.now()
      this.spotifyLastTickAt = Date.now()
      this.emit('state')
    } catch (e) {
      if (this.spotifyTrackId !== id || this.spotifyPlayGen !== gen) return
      const msg = typeof e === 'string' ? e : e instanceof Error ? e.message : 'Не удалось запустить трек в Spotify'
      const fatal = /SIGNED_OUT|недоступен в этом регионе/i.test(msg)
      this.failSpotify(msg, fatal ? 'fatal' : 'media')
    }
  }

  private finishSpotifyPlayback() {
    this.spotifyPlayGen++
    this.spotifyUserPaused = true
    this.spotifyStarted = false
    this.spotifyConfirmedPlaying = false
    this.spotifyPlaying = false
    this.spotifyWaiting = false
    this.emit('state')
    this.emit('loading')
  }

  private failSpotify(message: string, kind: 'media' | 'fatal' = 'media') {
    this.finishSpotifyPlayback()
    this.fail(message, kind)
  }

  private reportSpotifyMismatch(id: string, actualId: string) {
    if (this.spotifyMismatchLogged) return
    this.spotifyMismatchLogged = true
    journal('spotify', 'the web player started a different track')
    this.finishSpotifyPlayback()
    this.onSpotifyMismatch?.({ requestedId: id, actualId })
  }

  private tickSpotify() {
    const adTimedOut = this.spotifyTrackId && !this.spotifyUserPaused && this.spotifySawAd &&
      this.spotifyAdStartedAt > 0 && Date.now() - this.spotifyAdStartedAt >= 45_000
    if (adTimedOut) {
      this.failSpotify('Рекламный блок Spotify завис — нажмите «Воспроизвести», чтобы повторить', 'fatal')
      return
    }
    const startTimedOut = this.spotifyTrackId && !this.spotifyUserPaused && this.spotifyWaiting &&
      !this.spotifyConfirmedPlaying && Date.now() - this.spotifyPlayStartedAt >= SPOTIFY_START_TIMEOUT_MS
    if (startTimedOut) {
      this.failSpotify('Spotify не начал воспроизведение за отведённое время')
      return
    }
    const now = Date.now()
    if (
      this.spotifyTrackId &&
      this.spotifyStarted &&
      !this.spotifyConfirmedPlaying &&
      !this.spotifyUserPaused &&
      now - this.spotifyPlayStartedAt >= 190 &&
      now - this.spotifyLastPollAt >= 190
    ) {
      void this.pollSpotify()
    }
    if (!this.spotifyTrackId || !this.spotifyPlaying || this.spotifyWaiting) {
      this.spotifyLastTickAt = now
      return
    }
    if (this.spotifySeekTarget !== null && now - this.spotifySeekAt < 280) {
      this.spotifyLastTickAt = now
      return
    }
    const dt = (now - (this.spotifyLastTickAt || now)) / 1000
    this.spotifyLastTickAt = now
    if (dt > 0 && dt < 1.5) {
      const next = this.spotifyPos + dt
      this.spotifyPos = this.spotifyDur > 0 ? Math.min(this.spotifyDur, next) : next
      this.emit('time')
    }
    const pollDur = this.spotifyDur > 0 ? this.spotifyDur : this.spotifyExpectedDuration
    if (
      this.spotifyConfirmedPlaying &&
      pollDur > 5 &&
      pollDur - this.spotifyPos <= 3.0 &&
      now - this.spotifyLastPollAt >= 200
    ) {
      void this.pollSpotify()
    }
  }

  private checkSpotifyEndStall(
    rawPlaying: boolean,
    sameOrCleared: boolean,
    startPending: boolean,
    effectiveDur: number,
    rawPos: number,
  ): boolean {
    if (
      !this.spotifyConfirmedPlaying ||
      !this.spotifyStarted ||
      this.spotifyUserPaused ||
      startPending ||
      this.spotifySeekTarget !== null ||
      !rawPlaying ||
      !sameOrCleared ||
      effectiveDur <= 15 ||
      rawPos < effectiveDur - 1.5
    ) {
      this.spotifyEndStallAt = 0
      this.spotifyEndStallPos = -1
      return false
    }
    const now = Date.now()
    if (this.spotifyEndStallAt === 0 || rawPos > this.spotifyEndStallPos + 0.08) {
      this.spotifyEndStallAt = now
      this.spotifyEndStallPos = rawPos
      return false
    }
    if (now - this.spotifyEndStallAt >= 2200) {
      journal('spotify', 'ending stalled track at duration boundary')
      return true
    }
    return false
  }

  private async pollSpotify() {
    const id = this.spotifyTrackId
    const gen = this.spotifyPlayGen
    if (!id || !isTauri() || this.spotifyUserPaused || this.spotifyPolling === gen) return
    this.spotifyPolling = gen
    this.spotifyLastPollAt = Date.now()
    try {
      const raw = await invoke<Record<string, unknown>>('spotify_status')
      if (this.spotifyPlayGen !== gen) return
      const startPending = raw?.startPending === true
      if ((this.spotifyConfirmedPlaying || (this.spotifyStarted && !startPending)) &&
          (raw?.account === 'out' || raw?.phase === 'login')) {
        this.failSpotify('SIGNED_OUT', 'fatal')
        return
      }
      if (this.spotifyConfirmedPlaying && raw?.open === false) {
        this.failSpotify('Веб-плеер Spotify закрылся. Нажмите «Воспроизвести», чтобы открыть его снова.', 'fatal')
        return
      }
      const np = raw?.nowPlaying && typeof raw.nowPlaying === 'object' ? (raw.nowPlaying as Record<string, unknown>) : null
      const startAge = Date.now() - this.spotifyPlayStartedAt
      const isAd = np?.isAd === true
      const prevPlaying = this.spotifyPlaying
      const prevWaiting = this.spotifyWaiting
      const rawEnded = np?.trackEnded === true || raw?.trackEnded === true
      const endedTrackId =
        typeof np?.endedTrackId === 'string' && np.endedTrackId
          ? np.endedTrackId
          : typeof raw?.endedTrackId === 'string' && raw.endedTrackId
            ? raw.endedTrackId
            : null
      const prevPos = this.spotifyPos
      const npDurationEarly = Number(np?.duration) || 0
      const knownDur = this.spotifyDur > 0 ? this.spotifyDur : npDurationEarly > 0 ? npDurationEarly : this.spotifyExpectedDuration
      const npPosEarly = np && Number.isFinite(Number(np.position)) ? Number(np.position) : prevPos
      const unattributedNearEnd =
        knownDur <= 15 ||
        prevPos >= knownDur - Math.min(12, knownDur * 0.25) ||
        npPosEarly >= knownDur - 2
      const tooEarlyForStartEnd =
        this.spotifyStartAt === 0 && knownDur > 20 && prevPos < 3 && startAge < 4000
      const endedMatchesCurrent =
        rawEnded &&
        !tooEarlyForStartEnd &&
        (endedTrackId
          ? endedTrackId === id || endedTrackId === this.spotifyActualId
          : unattributedNearEnd)

      if (isAd) {
        // Post-roll ad right after our track finished: advance Alcyrel's queue immediately instead of stalling on the ad.
        if (this.spotifyConfirmedPlaying && this.spotifyStarted && !startPending && endedMatchesCurrent) {
          this.finishSpotifyPlayback()
          this.emit('ended')
          return
        }
        const now = Date.now()
        this.spotifyPostAdGraceAt = 0
        if (!this.spotifySawAd) {
          this.spotifySawAd = true
          this.spotifyAdStartedAt = now
        }
        if (now - this.spotifyAdStartedAt < 45_000) {
          this.spotifyPlayStartedAt = now
        }
        const adErr = typeof raw?.lastPlaybackError === 'string' && raw.lastPlaybackError ? raw.lastPlaybackError : ''
        const adPaused = np?.paused === true || raw?.playing === false
        const stalledAd = (Boolean(adErr) && now - this.spotifyAdStartedAt >= 4000) || (adPaused && now - this.spotifyAdStartedAt >= 10_000)
        if (stalledAd && now - this.spotifyAdRetriedAt >= 6000 && this.spotifyAdRestarts < 2) {
          this.spotifyAdRetriedAt = now
          this.spotifyAdRestarts += 1
          journal('spotify', 'retrying requested track after stalled ad break')
          void this.startSpotifyTrack(id, this.spotifyPos)
        }
        this.spotifyWaiting = true
        this.spotifyPlaying = false
        if (prevPlaying !== this.spotifyPlaying) this.emit('state')
        if (prevWaiting !== this.spotifyWaiting) this.emit('loading')
        return
      }

      const npTrackId =
        typeof np?.trackId === 'string' && np.trackId
          ? np.trackId
          : typeof raw?.actualTrackId === 'string' && raw.actualTrackId
            ? raw.actualTrackId
            : null
      const npLinkedFromId = typeof np?.linkedFromTrackId === 'string' ? np.linkedFromTrackId : null
      const npTitle = typeof np?.title === 'string' ? np.title.replace(/\s+/g, ' ').trim().toLowerCase() : ''
      const npDuration = Number(np?.duration) || 0
      const stripTag = (s: string) => s.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s*\[[^\]]*\]\s*/g, ' ').replace(/\s+/g, ' ').trim()
      const titleMatched =
        Boolean(npTitle && this.spotifyExpectedTitle) &&
        (npTitle === this.spotifyExpectedTitle ||
          (stripTag(npTitle) !== '' && stripTag(npTitle) === stripTag(this.spotifyExpectedTitle)))
      const relinkedTitleMatch =
        titleMatched &&
        this.spotifyExpectedDuration > 0 &&
        npDuration > 0 &&
        Math.abs(npDuration - this.spotifyExpectedDuration) <= 6
      const matchesRequested = npTrackId === id || npLinkedFromId === id || relinkedTitleMatch
      const rawPlaying = np ? np.paused === false : raw?.playing === true

      if (this.spotifySawAd) {
        const now = Date.now()
        if (!startPending && rawPlaying && matchesRequested) {
          // Spotify cleanly resumed our exact requested track after the ad break.
          this.spotifySawAd = false
          this.spotifyAdStartedAt = 0
          this.spotifyAdRetriedAt = 0
          this.spotifyPostAdGraceAt = 0
          this.spotifyAdRestarts = 0
        } else if (!startPending) {
          if (!this.spotifyPostAdGraceAt) {
            this.spotifyPostAdGraceAt = now
          }
          const graceElapsed = now - this.spotifyPostAdGraceAt
          if (matchesRequested) {
            // Give Spotify's post-ad transition 1.8s to unpause/buffer our track before gently resuming (never restarting from 0:00 prematurely!).
            if (graceElapsed >= 1800) {
              this.spotifySawAd = false
              this.spotifyAdStartedAt = 0
              this.spotifyPostAdGraceAt = 0
              if (this.spotifyAdRestarts < 2) {
                this.spotifyAdRestarts += 1
                journal('spotify', 'resuming requested track after ad break ended')
                void invoke<boolean>('spotify_control', { action: 'play', value: null })
                  .then((ok) => {
                    if (!ok && this.spotifyPlayGen === gen) {
                      void this.startSpotifyTrack(id, this.spotifyPos)
                    }
                  })
                  .catch(() => {})
              }
            }
          } else if (graceElapsed >= 1200) {
            // Wait past any brief inter-ad gap (Ad #1 -> Ad #2) before restarting if Spotify landed on a wrong track.
            this.spotifySawAd = false
            this.spotifyAdStartedAt = 0
            this.spotifyPostAdGraceAt = 0
            if (this.spotifyAdRestarts < 2) {
              this.spotifyAdRestarts += 1
              journal('spotify', 'restarting requested track after ad break ended')
              void this.startSpotifyTrack(id, this.spotifyPos)
            }
          }
          this.spotifyWaiting = true
          this.spotifyPlaying = false
          if (prevPlaying !== this.spotifyPlaying) this.emit('state')
          if (prevWaiting !== this.spotifyWaiting) this.emit('loading')
          return
        }
      }

      const playErr = typeof raw?.lastPlayError === 'string' && raw.lastPlayError ? raw.lastPlayError : ''
      if (!startPending && playErr && playErr !== this.spotifyLastLoggedErr) {
        this.spotifyLastLoggedErr = playErr
        journal('spotify', `playback warning: ${playErr}`)
      }
      const playbackErr = typeof raw?.lastPlaybackError === 'string' && raw.lastPlaybackError ? raw.lastPlaybackError : ''
      if (!startPending && playbackErr && playbackErr !== this.spotifyLastPlaybackErr) {
        this.spotifyLastPlaybackErr = playbackErr
        journal('spotify', `web player playback error: ${playbackErr}`)
      } else if (!playbackErr && rawPlaying) {
        this.spotifyLastPlaybackErr = ''
      }
      if (!startPending && playbackErr && /MEDIA_NOT_SUPPORTED|MEDIA_ELEMENT_ERROR|DECODE|FORMAT|NO_LICENSE/i.test(playbackErr)) {
        if (raw?.drm === false) {
          this.failSpotify('Widevine DRM недоступен в WebView2 — воспроизведение Spotify невозможно', 'fatal')
          return
        }
        if (!rawPlaying && !this.spotifyMediaErrRecovered) {
          this.spotifyMediaErrRecovered = true
          journal('spotify', 'recovering from web player media error')
          void this.startSpotifyTrack(id, this.spotifyPos, Boolean(this.spotifyContextUri || this.spotifyAlbumId))
          return
        }
      }

      // The status can still describe the outgoing track while the web player connects.
      if (!this.spotifyConfirmedPlaying && !matchesRequested) {
        if (!rawPlaying || startPending || !npTrackId || startAge < 3500) return
        if (typeof raw?.expectedTrackId === 'string' && raw.expectedTrackId && raw.expectedTrackId !== id) return
        if ((this.spotifyContextUri || this.spotifyAlbumId) && !this.spotifyRetriedWithContext) {
          this.spotifyRetriedWithContext = true
          journal('spotify', 'retrying playback with context after track mismatch')
          void this.startSpotifyTrack(id, this.spotifyPos, true)
        } else {
          this.reportSpotifyMismatch(id, npTrackId)
        }
        return
      }
      if (this.spotifyConfirmedPlaying && this.spotifyActualId && npTrackId && npTrackId !== this.spotifyActualId && !matchesRequested) {
        if (startPending || (this.spotifySeekTarget !== null && Date.now() - this.spotifySeekAt < 2400)) return
        if (
          this.spotifyStarted &&
          (endedMatchesCurrent || (this.spotifyDur > 0 && prevPos >= this.spotifyDur - Math.min(8, this.spotifyDur / 2)))
        ) {
          this.finishSpotifyPlayback()
          this.emit('ended')
        } else {
          this.reportSpotifyMismatch(id, npTrackId)
        }
        return
      }
      if (!startPending && matchesRequested && rawPlaying) this.spotifyActualId = npTrackId ?? id

      if (np) {
        const pos = Number(np.position)
        const dur = Number(np.duration)
        // Guard against a single Harmony transition frame carrying the outgoing track's middle position onto the new 0s track.
        if (
          !startPending &&
          !this.spotifyConfirmedPlaying &&
          this.spotifyStartAt === 0 &&
          this.spotifySwitchFromId &&
          this.spotifySwitchFromId !== id &&
          startAge < 2500 &&
          Number.isFinite(pos) &&
          pos > 5 &&
          this.spotifySwitchFromPos > 5 &&
          Math.abs(pos - this.spotifySwitchFromPos) <= 6
        ) {
          this.spotifyPos = 0
          this.spotifyWaiting = true
          if (prevWaiting !== this.spotifyWaiting) this.emit('loading')
          return
        }
        if (Number.isFinite(dur) && dur > 0) this.spotifyDur = dur
        const buf = Number(np.buffered)
        if (Number.isFinite(buf) && buf >= 0) {
          this.spotifyBuffered = this.spotifyDur > 0 ? Math.min(this.spotifyDur, buf) : buf
        }
        if (!startPending && Number.isFinite(pos) && pos >= 0) {
          const now = Date.now()
          const seekTarget = this.spotifySeekTarget
          const seekAge = now - this.spotifySeekAt
          const seekUpper = Math.min(2.5, Math.max(1.25, seekAge / 1000 + 0.4))
          if (seekTarget !== null && seekAge < 2400) {
            if (seekAge >= 250 && pos >= seekTarget - 0.04 && (!this.spotifySeekBackward || pos <= seekTarget + seekUpper)) {
              this.spotifySeekTarget = null
              this.spotifySeekBackward = false
              this.spotifyPos = Math.max(seekTarget, this.spotifyPos - 0.05, pos)
              this.spotifyLastTickAt = now
            } else if (seekAge >= 250 && pos >= seekTarget - 0.35 && pos < seekTarget - 0.04) {
              this.spotifyPos = Math.max(seekTarget, this.spotifyPos)
              this.spotifyLastTickAt = now
            }
          } else {
            this.spotifySeekTarget = null
            this.spotifySeekBackward = false
            if (!rawPlaying) {
              this.spotifyPos = pos
              this.spotifyLastTickAt = now
            } else {
              const dt =
                !this.spotifyWaiting && this.spotifyLastTickAt > 0
                  ? Math.min(1.2, Math.max(0, (now - this.spotifyLastTickAt) / 1000))
                  : 0
              const expected = this.spotifyPos + dt
              const diff = pos - expected
              if (!this.spotifyConfirmedPlaying || this.spotifyLastTickAt === 0 || diff > 1.2 || diff < -1.8) {
                this.spotifyPos = pos
                this.spotifyLastTickAt = now
              } else if (diff > 0.55) {
                // Smooth fast forward catch-up instead of snapping across short lyric lines
                this.spotifyPos = expected + diff * 0.65
                this.spotifyLastTickAt = now
              } else if (diff >= 0.04) {
                this.spotifyPos = expected + diff * 0.5
                this.spotifyLastTickAt = now
              } else if (diff < -0.22) {
                this.spotifyPos = Math.max(0, expected + Math.max(-0.35, diff * 0.65))
                this.spotifyLastTickAt = now
              } else if (diff < -0.14) {
                this.spotifyPos = Math.max(0, expected + Math.max(-0.04, diff * 0.2))
                this.spotifyLastTickAt = now
              }
            }
          }
        }
      }

      const dur = this.spotifyDur
      const effectiveDur = dur > 0 ? dur : this.spotifyExpectedDuration
      const sameTrack = matchesRequested || (npTrackId !== null && npTrackId === this.spotifyActualId)
      const rawPos = np && Number.isFinite(Number(np.position)) ? Number(np.position) : this.spotifyPos
      const bufferedToEnd = this.spotifyBuffered >= effectiveDur - 0.5
      const nearEndStopped =
        !rawPlaying &&
        !this.spotifyUserPaused &&
        sameTrack &&
        bufferedToEnd &&
        effectiveDur > 15 &&
        rawPos >= effectiveDur - 1.5 &&
        prevPos >= effectiveDur - 3
      const nearEndStalled = this.checkSpotifyEndStall(
        rawPlaying,
        bufferedToEnd && (sameTrack || (np === null && npTrackId === null && effectiveDur > 15 && prevPos >= effectiveDur - 1.5)),
        startPending,
        effectiveDur,
        rawPos,
      )
      const finishEnded =
        this.spotifyConfirmedPlaying &&
        this.spotifyStarted &&
        !startPending &&
        this.spotifySeekTarget === null &&
        (endedMatchesCurrent ||
          nearEndStalled ||
          (!rawPlaying &&
            sameTrack &&
            (nearEndStopped || (dur > 0 && prevPos >= dur - Math.min(3, dur / 2) && this.spotifyPos <= 1.5))))
      if (finishEnded) {
        this.finishSpotifyPlayback()
        this.emit('ended')
        return
      }

      if (rawPlaying && !startPending) {
        this.spotifyConfirmedPlaying = true
        this.spotifyStarted = true
        this.spotifyWaiting = false
        this.spotifyPlaying = true
        this.spotifySwitchFromId = null
        this.spotifySwitchFromPos = 0
        this.spotifyUnexpectedPauseCount = 0
        this.spotifyAutoResumeTried = false
      } else if (!this.spotifyConfirmedPlaying) {
        this.spotifyWaiting = true
      } else {
        if (this.spotifyConfirmedPlaying && this.spotifyStarted && !this.spotifyUserPaused) {
          this.spotifyUnexpectedPauseCount += 1
          if (this.spotifyUnexpectedPauseCount >= 2 && !this.spotifyAutoResumeTried) {
            this.spotifyAutoResumeTried = true
            const posNow = this.spotifyPos || 0
            journal('spotify', 'resuming after unexpected pause')
            void invoke<boolean>('spotify_control', { action: 'play', value: null })
              .then((ok) => {
                if (!ok && this.spotifyPlayGen === gen) {
                  void this.startSpotifyTrack(id, posNow)
                }
              })
              .catch(() => {})
          } else if (this.spotifyAutoResumeTried && this.spotifyUnexpectedPauseCount >= 6) {
            this.failSpotify(this.spotifyLastPlaybackErr || 'Воспроизведение Spotify прервалось')
            return
          }
        }
        this.spotifyPlaying = false
        this.spotifyWaiting = false
      }
      this.emit('time')
      if (prevPlaying !== this.spotifyPlaying) this.emit('state')
      if (prevWaiting !== this.spotifyWaiting) this.emit('loading')
      this.maybeEmitBuffered()
    } catch {
      // ignore transient eval timeouts while the hidden webview navigates
    } finally {
      if (this.spotifyPolling === gen) this.spotifyPolling = null
    }
  }

  get isYtWebview(): boolean {
    return Boolean(this.ytWebviewVideoId)
  }

  get ytWebviewInfo(): YtWebviewMeta {
    return this.ytWebviewMeta
  }

  setYtWebviewAudioOnly(on: boolean) {
    this.ytWebviewAudioOnly = on
    if (this.ytWebviewVideoId && isTauri()) {
      void invoke('yt_player_control', { action: 'audioOnly', value: on }).catch(() => {})
    }
  }

  setYtWebviewQuality(level: string) {
    this.ytWebviewQualityPref = level || 'auto'
    if (this.ytWebviewVideoId && isTauri()) {
      void invoke('yt_player_control', { action: 'quality', value: this.ytWebviewQualityPref }).catch(() => {})
    }
  }

  setYtWebviewZoomFill(on: boolean) {
    this.ytWebviewZoomFill = on
    if (this.ytWebviewVideoId && isTauri()) {
      void invoke('yt_player_control', { action: 'zoomFill', value: on }).catch(() => {})
    }
  }

  setYtWebviewFullscreen(on: boolean) {
    this.ytWebviewFullscreen = on
    if (this.ytWebviewVideoId && isTauri()) {
      void invoke('yt_player_control', { action: 'fullscreen', value: on }).catch(() => {})
    }
  }

  setYtWebviewCaptions(on: boolean, lang?: string | null) {
    this.ytWebviewCaptionsOn = on
    this.ytWebviewCaptionLang = lang ?? ''
    if (this.ytWebviewVideoId && isTauri()) {
      void invoke('yt_player_control', {
        action: 'captions',
        value: { on, lang: this.ytWebviewCaptionLang },
      }).catch(() => {})
    }
  }

  private async startYtWebview(videoId: string, startAt: number, forceSeek = false) {
    if (!isTauri() || this.ytWebviewVideoId !== videoId) return
    const gen = ++this.ytWebviewPlayGen
    this.ytWebviewWaiting = true
    this.ytWebviewConfirmedPlaying = false
    this.ytWebviewUserPaused = false
    this.ytWebviewPlayStartedAt = Date.now()
    this.ytWebviewLastTickAt = Date.now()
    const trackSeek = startAt > 0.5 || forceSeek
    this.ytWebviewSeekTarget = trackSeek ? startAt : null
    this.ytWebviewSeekAt = trackSeek ? Date.now() : 0
    this.emit('loading')
    try {
      await invoke<boolean>('yt_player_play', {
        videoId,
        startAt,
        volume: this.outputGain,
        muted: this.isMuted,
        rate: this.rate,
        audioOnly: this.ytWebviewAudioOnly,
        quality: this.ytWebviewQualityPref,
        zoomFill: this.ytWebviewZoomFill,
        fullscreen: this.ytWebviewFullscreen,
        captionsOn: this.ytWebviewCaptionsOn,
        captionLang: this.ytWebviewCaptionLang,
        autoplay: true,
      })
      if (this.ytWebviewPlayGen !== gen || this.ytWebviewVideoId !== videoId) return
      this.ytWebviewStarted = true
    } catch (e) {
      if (this.ytWebviewPlayGen !== gen || this.ytWebviewVideoId !== videoId) return
      const msg = e instanceof Error ? e.message : String(e)
      this.fail(msg || 'Не удалось запустить встроенный плеер YouTube', 'fatal')
    }
  }

  private tickYtWebview() {
    if (!this.ytWebviewVideoId || !this.ytWebviewPlaying || this.ytWebviewWaiting || this.ytWebviewUserPaused) return
    const now = Date.now()
    if (this.ytWebviewSeekTarget !== null && now - this.ytWebviewSeekAt < 350) return
    const dt = this.ytWebviewLastTickAt > 0 ? Math.min(0.6, Math.max(0, (now - this.ytWebviewLastTickAt) / 1000)) : 0
    this.ytWebviewLastTickAt = now
    if (dt <= 0) return
    this.ytWebviewPos += dt * this.rate
    if (this.ytWebviewDur > 0 && this.ytWebviewPos > this.ytWebviewDur) {
      this.ytWebviewPos = this.ytWebviewDur
    }
    this.emit('time')
  }

  private async pollYtWebview() {
    const vid = this.ytWebviewVideoId
    if (!vid || !isTauri()) return
    const gen = this.ytWebviewPlayGen
    if (this.ytWebviewPolling === gen) return
    this.ytWebviewPolling = gen
    try {
      const raw = await invoke<RawYtWebviewState>('yt_player_state')
      if (this.ytWebviewPlayGen !== gen || this.ytWebviewVideoId !== vid || !raw) return

      if (typeof raw.bridgeInstance === 'string' && raw.bridgeInstance && raw.bridgeInstance !== this.ytWebviewBridgeInstance) {
        this.ytWebviewBridgeInstance = raw.bridgeInstance
        this.ytWebviewLastPointerAt = 0
        this.ytWebviewLastToggleSeq = 0
        this.ytWebviewLastFullscreenSeq = 0
        this.ytWebviewLastEscapeSeq = 0
        this.ytWebviewLastMuteSeq = 0
      }

      if (typeof raw.lastPointerAt === 'number' && raw.lastPointerAt > this.ytWebviewLastPointerAt) {
        this.ytWebviewLastPointerAt = raw.lastPointerAt
        this.onYtWebviewActivity?.()
      }
      if (typeof raw.userFullscreenSeq === 'number' && raw.userFullscreenSeq > this.ytWebviewLastFullscreenSeq) {
        this.ytWebviewLastFullscreenSeq = raw.userFullscreenSeq
        this.onYtWebviewFullscreenToggle?.()
      }
      if (typeof raw.userEscapeSeq === 'number' && raw.userEscapeSeq > this.ytWebviewLastEscapeSeq) {
        this.ytWebviewLastEscapeSeq = raw.userEscapeSeq
        this.onYtWebviewEscape?.()
      }
      if (typeof raw.userMuteSeq === 'number' && raw.userMuteSeq > this.ytWebviewLastMuteSeq) {
        this.ytWebviewLastMuteSeq = raw.userMuteSeq
        this.onYtWebviewMuteToggle?.()
      }
      if (typeof raw.userToggleSeq === 'number' && raw.userToggleSeq > this.ytWebviewLastToggleSeq) {
        this.ytWebviewLastToggleSeq = raw.userToggleSeq
        if (raw.lastUserToggle === 'pause') {
          this.ytWebviewUserPaused = true
          this.ytWebviewPlaying = false
          this.ytWebviewWaiting = false
          this.onYtWebviewUserToggle?.(false)
          this.emit('state')
          this.emit('loading')
          return
        }
        if (raw.lastUserToggle === 'play') {
          this.ytWebviewUserPaused = false
          this.ytWebviewWaiting = !raw.playing
          this.ytWebviewPlaying = Boolean(raw.playing)
          this.onYtWebviewUserToggle?.(true)
          this.emit('state')
          this.emit('loading')
        }
      }

      const prevMeta = this.ytWebviewMeta
      const nextQualities = Array.isArray(raw.qualities) ? raw.qualities : prevMeta.qualities
      const nextCaptions = Array.isArray(raw.captionTracks) ? raw.captionTracks : prevMeta.captionTracks
      const rawVid = typeof raw.videoId === 'string' ? raw.videoId : ''
      const rawReq = typeof raw.requestedVideoId === 'string' ? raw.requestedVideoId : ''
      const matchesRequested = rawVid === vid && (!rawReq || rawReq === vid)
      const nextMeta: YtWebviewMeta = {
        ready: matchesRequested && Boolean(raw.ready),
        frameReady: matchesRequested && Boolean(raw.frameReady),
        videoId: rawVid || vid,
        quality: typeof raw.quality === 'string' ? raw.quality : prevMeta.quality,
        qualities: nextQualities,
        captionTracks: nextCaptions,
        videoWidth: matchesRequested && typeof raw.videoWidth === 'number' && raw.videoWidth > 0 ? raw.videoWidth : prevMeta.videoWidth,
        videoHeight: matchesRequested && typeof raw.videoHeight === 'number' && raw.videoHeight > 0 ? raw.videoHeight : prevMeta.videoHeight,
        isLive: Boolean(raw.isLive),
        adPlaying: Boolean(raw.adPlaying),
      }
      const metaChanged =
        nextMeta.ready !== prevMeta.ready ||
        nextMeta.frameReady !== prevMeta.frameReady ||
        nextMeta.videoId !== prevMeta.videoId ||
        nextMeta.quality !== prevMeta.quality ||
        nextMeta.videoWidth !== prevMeta.videoWidth ||
        nextMeta.videoHeight !== prevMeta.videoHeight ||
        nextMeta.isLive !== prevMeta.isLive ||
        nextMeta.adPlaying !== prevMeta.adPlaying ||
        nextMeta.qualities.length !== prevMeta.qualities.length ||
        nextMeta.captionTracks.length !== prevMeta.captionTracks.length
      if (metaChanged) this.ytWebviewMeta = nextMeta

      const startAge = Date.now() - this.ytWebviewPlayStartedAt
      if (!matchesRequested) {
        if (!this.ytWebviewUserPaused && !this.ytWebviewConfirmedPlaying && startAge > YT_WEBVIEW_START_TIMEOUT_MS) {
          this.ytWebviewWaiting = false
          this.ytWebviewPlaying = false
          this.fail('Встроенный плеер YouTube не успел загрузить видео', 'media')
          return
        }
        const prevPlaying = this.ytWebviewPlaying
        const prevWaiting = this.ytWebviewWaiting
        this.ytWebviewPlaying = false
        this.ytWebviewWaiting = !this.ytWebviewUserPaused
        if (prevPlaying !== this.ytWebviewPlaying || metaChanged) this.emit('state')
        if (prevWaiting !== this.ytWebviewWaiting) this.emit('loading')
        return
      }

      if (raw.autoplayBlocked && !this.ytWebviewUserPaused) {
        this.ytWebviewWaiting = false
        this.ytWebviewPlaying = false
        this.fail('Встроенный плеер YouTube заблокировал автовоспроизведение', 'blocked')
        return
      }
      if (raw.error && !raw.playing && !this.ytWebviewUserPaused && startAge > 2500) {
        this.ytWebviewWaiting = false
        this.ytWebviewPlaying = false
        if (raw.errorStatus === 'LOGIN_REQUIRED') {
          this.fail('YouTube требует повторный вход — обновите сессию через «Alcyrel Мост»', 'fatal')
        } else {
          this.fail(raw.error, 'fatal')
        }
        return
      }
      if (!this.ytWebviewUserPaused && !this.ytWebviewConfirmedPlaying && startAge > YT_WEBVIEW_START_TIMEOUT_MS) {
        this.ytWebviewWaiting = false
        this.ytWebviewPlaying = false
        this.fail('Встроенный плеер YouTube не успел загрузить видео', 'media')
        return
      }

      const prevPlaying = this.ytWebviewPlaying
      const prevWaiting = this.ytWebviewWaiting
      const dur = Number(raw.duration)
      if (Number.isFinite(dur) && dur > 0) this.ytWebviewDur = dur
      const buf = Number(raw.buffered)
      if (Number.isFinite(buf) && buf >= 0) {
        this.ytWebviewBuffered = this.ytWebviewDur > 0 ? Math.min(this.ytWebviewDur, buf) : buf
      }

      const pos = Number(raw.position)
      const now = Date.now()
      if (Number.isFinite(pos) && pos >= 0 && raw.ready) {
        const seekTarget = this.ytWebviewSeekTarget
        const seekAge = now - this.ytWebviewSeekAt
        if (seekTarget !== null && seekAge < 2200) {
          if (seekAge >= 250 && Math.abs(pos - seekTarget) <= 2.5) {
            this.ytWebviewSeekTarget = null
            this.ytWebviewPos = pos
            this.ytWebviewLastTickAt = now
          }
        } else {
          this.ytWebviewSeekTarget = null
          this.ytWebviewPos = pos
          this.ytWebviewLastTickAt = now
        }
      }

      if (
        this.ytWebviewConfirmedPlaying &&
        raw.ended &&
        !raw.adPlaying &&
        !this.ytWebviewUserPaused &&
        this.ytWebviewSeekTarget === null
      ) {
        this.ytWebviewConfirmedPlaying = false
        this.ytWebviewPlaying = false
        this.ytWebviewWaiting = false
        if (this.ytWebviewDur > 0) this.ytWebviewPos = this.ytWebviewDur
        this.emit('time')
        this.emit('state')
        this.emit('loading')
        this.emit('ended')
        return
      }

      const seekGrace =
        this.ytWebviewSeekTarget !== null &&
        now - this.ytWebviewSeekAt < 1800 &&
        this.ytWebviewConfirmedPlaying &&
        !this.ytWebviewUserPaused
      if (raw.playing && !raw.adPlaying && !this.ytWebviewUserPaused) {
        this.ytWebviewConfirmedPlaying = true
        this.ytWebviewStarted = true
        this.ytWebviewPlaying = true
        this.ytWebviewWaiting = false
      } else if (seekGrace && !raw.adPlaying) {
        this.ytWebviewPlaying = true
        this.ytWebviewWaiting = now - this.ytWebviewSeekAt >= 650 && Boolean(raw.buffering)
      } else if (!this.ytWebviewUserPaused && (raw.buffering || raw.adPlaying || !this.ytWebviewConfirmedPlaying)) {
        this.ytWebviewPlaying = false
        this.ytWebviewWaiting = true
      } else {
        this.ytWebviewPlaying = false
        this.ytWebviewWaiting = false
      }

      this.emit('time')
      if (prevPlaying !== this.ytWebviewPlaying || metaChanged) this.emit('state')
      if (prevWaiting !== this.ytWebviewWaiting) this.emit('loading')
      this.maybeEmitBuffered()
    } catch {
      // ignore transient eval timeouts while yt-player navigates
    } finally {
      if (this.ytWebviewPolling === gen) this.ytWebviewPolling = null
    }
  }

  private setEqMode(mode: EqMode, attached: boolean | null = null) {
    this.currentEqMode = mode
    useEqualizer.getState().setEqMode(mode, attached)
  }

  /** Loads a stream URL (HLS through the Rust proxy, Spotify/YouTube WebView fallback, anything else directly). */
  load(url: string, startAt = 0, autoplay = true, options?: StreamOptions) {
    const isSpotify = url.startsWith('spotify:track:')
    const isYtWebview = url.startsWith('yt-webview:')
    const prevSpotifyId = isSpotify ? this.spotifyTrackId : null
    const prevSpotifyPos = isSpotify ? this.spotifyPos : 0
    const prevYtId = isYtWebview ? this.ytWebviewVideoId : null
    const prevYtPos = isYtWebview ? this.ytWebviewPos : 0
    const fadeSec = !isSpotify && !isYtWebview && autoplay ? this.pendingCrossfadeSec : 0
    this.pendingCrossfadeSec = 0
    this.teardown(isSpotify && autoplay, fadeSec, isYtWebview && autoplay)
    if (this.normalizeVolume && !fadeSec) resetNormalization()
    this.recovered = false
    this.lastError = ''
    this.lastErrorKind = 'media'
    if (isSpotify) {
      if (this.rate !== 1) {
        this.rate = 1
        this.applyPlaybackRate(this.audio)
      }
      this.setEqMode('spotify')
      const id = url.slice('spotify:track:'.length).trim()
      this.spotifyTrackId = id
      this.spotifyStartAt = startAt
      this.spotifySwitchFromId = prevSpotifyId && prevSpotifyId !== id && startAt === 0 ? prevSpotifyId : null
      this.spotifySwitchFromPos = this.spotifySwitchFromId ? prevSpotifyPos : 0
      this.spotifyContextUri = options?.spotifyContextUri
      this.spotifyAlbumId = options?.spotifyAlbumId
      this.spotifyUid = options?.spotifyUid
      this.spotifyExpectedTitle = options?.spotifyTitle ? options.spotifyTitle.replace(/\s+/g, ' ').trim().toLowerCase() : ''
      this.spotifyExpectedDuration = options?.spotifyDuration ?? 0
      this.spotifyPos = startAt
      this.spotifyWaiting = autoplay
      this.spotifyUserPaused = !autoplay
      this.onSource?.({ url, hls: null, drm: options?.drm, waveformUrl: options?.waveformUrl })
      this.emit('loading')
      this.emit('time')
      if (isTauri()) {
        if (autoplay) void this.startSpotifyTrack(id, startAt)
        this.spotifyPoll = setInterval(() => void this.pollSpotify(), 900)
        this.spotifyTick = setInterval(() => this.tickSpotify(), 200)
      }
      return
    }
    if (isYtWebview) {
      this.setEqMode('ready', false)
      const vid = url.slice('yt-webview:'.length).trim()
      this.ytWebviewVideoId = vid
      this.ytWebviewLastMuted = this.isMuted
      this.ytWebviewPos = startAt
      this.ytWebviewWaiting = autoplay
      this.ytWebviewUserPaused = !autoplay
      this.ytWebviewPlayStartedAt = Date.now()
      this.ytWebviewLastTickAt = Date.now()
      this.ytWebviewMeta = emptyYtWebviewMeta(vid)
      this.onSource?.({ url, hls: null })
      this.emit('state')
      this.emit('loading')
      this.emit('time')
      if (isTauri()) {
        const restartSameFromZero = prevYtId === vid && startAt === 0 && prevYtPos > 1.5
        if (autoplay) void this.startYtWebview(vid, startAt, restartSameFromZero)
        this.ytWebviewPoll = setInterval(() => void this.pollYtWebview(), 220)
        this.ytWebviewTick = setInterval(() => this.tickYtWebview(), 180)
      }
      return
    }
    const replaceAudioElement = () => {
      const prev = this.audio
      prev.pause()
      detachAudioFromEqualizer(prev)
      prev.removeAttribute?.('src')
      prev.load?.()
      const fresh = this.createAudio()
      fresh.muted = this.isMuted
      fresh.volume = fadeSec > 0 && this.fadingOut ? 0 : this.outputGain
      this.audio = fresh
    }
    const attachHls = (HlsClass: HlsConstructor) => {
      if (this.audioLoad !== load) return
      if (options?.drm) {
        this.setEqMode('drm')
        // EME protected audio must never attach to MediaElementAudioSourceNode
        if (isAudioCapturedByEq(this.audio)) replaceAudioElement()
      } else {
        this.audio.removeAttribute?.('crossorigin')
        this.setEqMode('ready', attachAudioToEqualizer(this.audio))
      }
      const a = this.audio
      this.applyPlaybackRate(a)
      const hls = new HlsClass({
        ...(options?.drm ? drmConfig(options.drm) : {}),
        loader: isTauri() ? TauriLoader : HlsClass.DefaultConfig.loader,
        enableWorker: true,
        startPosition: startAt > 0 ? startAt : -1,
        // A song is a few MB: keep it whole in both directions, so seeking is instant and the waveform fills in.
        maxBufferLength: 600,
        maxMaxBufferLength: 600,
        backBufferLength: 600,
        startFragPrefetch: true,
        maxBufferHole: 0.25,
      })
      this.hls = hls
      this.onSource?.({ url, rawUrl: options?.rawUrl, hls, getDuration: () => this.duration, ...options })
      if (!options?.drm) {
        hls.on(HlsClass.Events.MEDIA_ATTACHED, () => {
          if (this.hls === hls && this.audioLoad === load) {
            this.setEqMode('ready', attachAudioToEqualizer(a))
          }
        })
      }
      hls.on(HlsClass.Events.MANIFEST_PARSED, () => {
        if (this.hls !== hls || this.audioLoad !== load) return
        load.ready = true
        if (load.pendingSeek !== undefined && load.pendingSeek !== null) {
          const seekTo = load.pendingSeek
          load.pendingSeek = null
          this.audioSeekAt = Date.now()
          this.audioSeekTarget = seekTo
          this.audioSeekSrc = a.src
          a.currentTime = seekTo
        }
        this.playAudio(load)
      })
      hls.on(HlsClass.Events.BUFFER_EOS, () => {
        if (this.hls === hls) this.maybeEmitBuffered(true)
      })
      hls.on(HlsClass.Events.FRAG_BUFFERED, () => {
        if (this.hls === hls) this.maybeEmitBuffered()
      })
      hls.on(HlsClass.Events.ERROR, (_e, data: ErrorData) => {
        if (this.hls !== hls || !data.fatal) return
        if (data.type === HlsClass.ErrorTypes.MEDIA_ERROR && !this.recovered) {
          this.recovered = true
          hls.recoverMediaError()
          return
        }
        this.fail(`${data.type}: ${data.details}`)
      })
      hls.loadSource(url)
      hls.attachMedia(a)
    }
    const attachDirect = () => {
      if (this.audioLoad !== load) return
      const raw = options?.rawUrl
      const blobUrl = isTauri()
        ? ((raw && raw !== url ? takePreloadedBlobUrl(raw) : null) ?? takePreloadedBlobUrl(url))
        : null
      if (blobUrl) this.objectUrl = blobUrl
      const playUrl = blobUrl ?? url
      const corsSafe =
        playUrl.startsWith('blob:') || playUrl.startsWith('data:') || CORS_STREAM_RE.test(playUrl)
      if (!corsSafe && isAudioCapturedByEq(this.audio)) {
        replaceAudioElement()
      }
      const a = this.audio
      this.applyPlaybackRate(a)
      if (CORS_STREAM_RE.test(playUrl)) {
        (a as HTMLAudioElement & { crossOrigin?: string | null }).crossOrigin = 'anonymous'
      } else {
        a.removeAttribute?.('crossorigin')
      }
      // Report the route actually taken. Being unprotected does not imply the stream is Web Audio compatible.
      this.setEqMode('ready', corsSafe && attachAudioToEqualizer(a))
      if (!corsSafe && isTauri()) {
        journal('player', 'equalizer: bypassed non-CORS direct audio stream')
      }
      this.onSource?.({ url: playUrl, rawUrl: options?.rawUrl ?? url, hls: null, ...options })
      a.src = playUrl
      if (startAt > 0) a.currentTime = startAt
      this.playAudio(load)
    }
    const load: AudioLoad = { autoplay, ready: true, pendingSeek: null }
    this.audioLoad = load
    if (url.toLowerCase().includes('.m3u8')) {
      if (hlsCtor) {
        if (hlsCtor.isSupported()) {
          load.ready = false
          attachHls(hlsCtor)
        } else {
          attachDirect()
        }
      } else {
        load.ready = false
        void loadHls().then((HlsClass) => {
          if (this.audioLoad !== load) return
          if (HlsClass?.isSupported()) {
            attachHls(HlsClass)
          } else {
            load.ready = true
            attachDirect()
          }
        })
      }
    } else {
      attachDirect()
    }
    if (fadeSec > 0 && this.fadingOut) {
      this.scheduleCrossfadeWhenPlaying(fadeSec)
    }
    this.emit('loading')
  }

  stop() {
    this.teardown()
    this.setEqMode('ready')
    clearWaveformCapture()
    suspendEqualizerContext(0)
    this.emit('state')
  }

  play() {
    if (this.spotifyTrackId) {
      if (!this.spotifyUserPaused && (this.spotifyWaiting || this.spotifyPlaying)) return
      const id = this.spotifyTrackId
      const pendingSeek = this.spotifySeekTarget
      this.spotifyUserPaused = false
      this.spotifyUnexpectedPauseCount = 0
      this.spotifyAutoResumeTried = false
      this.spotifyEndStallAt = 0
      this.spotifyEndStallPos = -1
      this.spotifyLastPlaybackErr = ''
      this.lastError = ''
      this.lastErrorKind = 'media'
      if (!this.spotifyStarted || !this.spotifyConfirmedPlaying || pendingSeek !== null) {
        // A seek while paused may only have changed the web player's UI. Pair the position with the track ID on resume.
        void this.startSpotifyTrack(id, pendingSeek ?? this.spotifyPos)
      } else {
        const gen = ++this.spotifyPlayGen
        this.spotifyPlaying = true
        this.spotifyPlayStartedAt = Date.now()
        this.emit('state')
        if (isTauri()) {
          void invoke('spotify_status', {
            request: { kind: 'volume', volume: this.outputGain, muted: this.isMuted },
          }).catch(() => {})
          void invoke<boolean>('spotify_control', { action: 'play', value: null })
            .then((ok) => { if (!ok && this.spotifyPlayGen === gen) void this.startSpotifyTrack(id, this.spotifyPos) })
            .catch(() => {})
        }
      }
      return
    }
    if (this.ytWebviewVideoId) {
      if (!this.ytWebviewUserPaused && (this.ytWebviewWaiting || this.ytWebviewPlaying)) return
      const vid = this.ytWebviewVideoId
      const pendingSeek = this.ytWebviewSeekTarget
      this.ytWebviewUserPaused = false
      this.lastError = ''
      this.lastErrorKind = 'media'
      if (!this.ytWebviewStarted || !this.ytWebviewConfirmedPlaying) {
        void this.startYtWebview(vid, pendingSeek ?? this.ytWebviewPos)
      } else {
        const gen = ++this.ytWebviewPlayGen
        this.ytWebviewPlaying = true
        this.ytWebviewWaiting = false
        this.ytWebviewLastTickAt = Date.now()
        this.emit('state')
        this.emit('loading')
        if (isTauri()) {
          if (pendingSeek !== null) {
            void invoke('yt_player_control', { action: 'seek', value: pendingSeek }).catch(() => {})
          }
          void invoke<boolean>('yt_player_control', { action: 'play', value: null })
            .then((ok) => {
              if (!ok && this.ytWebviewPlayGen === gen) void this.startYtWebview(vid, this.ytWebviewPos)
            })
            .catch(() => {})
        }
      }
      return
    }
    if (this.audioLoad) {
      this.audioLoad.autoplay = true
      this.playAudio(this.audioLoad)
      this.emit('loading')
    }
  }

  pause() {
    this.stopCrossfade(true)
    if (this.spotifyTrackId) {
      this.spotifyUserPaused = true
      this.spotifyUnexpectedPauseCount = 0
      this.spotifyAutoResumeTried = false
      this.spotifyEndStallAt = 0
      this.spotifyEndStallPos = -1
      this.spotifyPlayGen += 1
      if (this.spotifySeekTimer) {
        clearTimeout(this.spotifySeekTimer)
        this.spotifySeekTimer = null
      }
      if (this.spotifyVolumeTimer) {
        clearTimeout(this.spotifyVolumeTimer)
        this.spotifyVolumeTimer = null
      }
      this.spotifyPlaying = false
      this.spotifyWaiting = false
      this.emit('state')
      this.emit('loading')
      if (isTauri()) void invoke('spotify_control', { action: 'pause', value: null }).catch(() => {})
      return
    }
    if (this.ytWebviewVideoId) {
      this.ytWebviewUserPaused = true
      this.ytWebviewPlayGen += 1
      if (this.ytWebviewSeekTimer) {
        clearTimeout(this.ytWebviewSeekTimer)
        this.ytWebviewSeekTimer = null
      }
      if (this.ytWebviewVolumeTimer) {
        clearTimeout(this.ytWebviewVolumeTimer)
        this.ytWebviewVolumeTimer = null
      }
      this.ytWebviewPlaying = false
      this.ytWebviewWaiting = false
      this.emit('state')
      this.emit('loading')
      if (isTauri()) void invoke('yt_player_control', { action: 'pause', value: null }).catch(() => {})
      return
    }
    if (this.audioLoad) this.audioLoad.autoplay = false
    this.audio.pause()
    suspendEqualizerContext(1500)
    this.emit('loading')
  }

  seek(sec: number) {
    if (!Number.isFinite(sec)) return
    this.stopCrossfade(true)
    this.seekSerial += 1
    const target = Math.max(0, sec)
    if (this.spotifyTrackId) {
      this.spotifySeekBackward = target < this.spotifyPos - 0.5
      this.spotifyPos = target
      this.spotifySeekTarget = target
      this.spotifySeekAt = Date.now()
      this.spotifyLastTickAt = Date.now()
      this.spotifyUnexpectedPauseCount = 0
      this.spotifyAutoResumeTried = false
      this.spotifyEndStallAt = 0
      this.spotifyEndStallPos = -1
      if (this.spotifyBuffered > 0 && target > this.spotifyBuffered + 0.5) {
        this.spotifyBuffered = 0
      }
      this.emit('time')
      if (isTauri() && !this.spotifyUserPaused) {
        const sendSeek = () => {
          this.spotifySeekTimer = null
          this.spotifyLastSeekSentAt = Date.now()
          void invoke('spotify_control', { action: 'seek', value: this.spotifySeekTarget ?? target }).catch(() => {})
        }
        const elapsed = Date.now() - this.spotifyLastSeekSentAt
        if (elapsed >= 45 && !this.spotifySeekTimer) {
          sendSeek()
        } else if (!this.spotifySeekTimer) {
          this.spotifySeekTimer = setTimeout(sendSeek, Math.max(16, 45 - elapsed))
        }
      }
      return
    }
    if (this.ytWebviewVideoId) {
      this.ytWebviewPos = target
      this.ytWebviewSeekTarget = target
      this.ytWebviewSeekAt = Date.now()
      this.ytWebviewLastTickAt = Date.now()
      this.emit('time')
      if (isTauri()) {
        const sendSeek = () => {
          this.ytWebviewSeekTimer = null
          this.ytWebviewLastSeekSentAt = Date.now()
          void invoke('yt_player_control', {
            action: 'seek',
            value: this.ytWebviewSeekTarget ?? target,
          }).catch(() => {})
        }
        const elapsed = Date.now() - this.ytWebviewLastSeekSentAt
        if (elapsed >= 50 && !this.ytWebviewSeekTimer) {
          sendSeek()
        } else if (!this.ytWebviewSeekTimer) {
          this.ytWebviewSeekTimer = setTimeout(sendSeek, Math.max(16, 50 - elapsed))
        }
      }
      return
    }
    this.audioSeekAt = Date.now()
    this.audioSeekTarget = target
    this.audioSeekSrc = this.audio.src
    if (this.hls && this.audioLoad && !this.audioLoad.ready) {
      this.audioLoad.pendingSeek = target
      this.audioSeekingPending = false
      this.emit('time')
      return
    }
    this.audioSeekingPending = true
    if (this.audioSeekTimer) clearTimeout(this.audioSeekTimer)
    this.audioSeekTimer = setTimeout(() => {
      this.audioSeekTimer = null
      this.emit('loading')
    }, 360)
    this.audio.currentTime = target
    this.emit('time')
  }

  setVolume(v: number, muted: boolean) {
    this.baseVolume = v
    this.isMuted = muted
    const gain = this.outputGain
    if (!this.fadeTimer && !this.fadingOut) {
      this.audio.volume = gain * this.preFadeFactor
    }
    this.audio.muted = muted
    if (this.fadingOut) {
      this.fadingOut.audio.muted = muted
    }
    if (this.spotifyTrackId && isTauri() && !this.spotifyUserPaused) {
      const sendVolume = () => {
        this.spotifyVolumeTimer = null
        this.spotifyLastVolumeSentAt = Date.now()
        void invoke('spotify_status', {
          request: { kind: 'volume', volume: this.outputGain, muted: this.isMuted },
        }).catch(() => {})
      }
      const elapsed = Date.now() - this.spotifyLastVolumeSentAt
      if (elapsed >= 50 && !this.spotifyVolumeTimer) {
        sendVolume()
      } else if (!this.spotifyVolumeTimer) {
        this.spotifyVolumeTimer = setTimeout(sendVolume, Math.max(16, 50 - elapsed))
      }
    }
    if (this.ytWebviewVideoId && isTauri()) {
      if (this.ytWebviewLastMuted !== this.isMuted) {
        this.ytWebviewLastMuted = this.isMuted
        void invoke('yt_player_control', { action: 'mute', value: this.isMuted }).catch(() => {})
      }
      const sendVolume = () => {
        this.ytWebviewVolumeTimer = null
        this.ytWebviewLastVolumeSentAt = Date.now()
        void invoke('yt_player_control', { action: 'volume', value: this.outputGain }).catch(() => {})
      }
      const elapsed = Date.now() - this.ytWebviewLastVolumeSentAt
      if (elapsed >= 50 && !this.ytWebviewVolumeTimer) {
        sendVolume()
      } else if (!this.ytWebviewVolumeTimer) {
        this.ytWebviewVolumeTimer = setTimeout(sendVolume, Math.max(16, 50 - elapsed))
      }
    }
  }

  get playbackRate(): number {
    return this.rate
  }

  setPlaybackRate(nextRate: number) {
    const clamped = Math.min(2, Math.max(0.25, Number.isFinite(nextRate) ? nextRate : 1))
    const rounded = Math.round(clamped * 100) / 100
    this.rate = rounded
    this.applyPlaybackRate(this.audio)
    if (this.fadingOut) this.applyPlaybackRate(this.fadingOut.audio)
    if (this.ytWebviewVideoId && isTauri()) {
      void invoke('yt_player_control', { action: 'rate', value: rounded }).catch(() => {})
    }
    this.emit('state')
  }

  get preservesPitch(): boolean {
    return this.keepPitch
  }

  setPreservesPitch(preserve: boolean) {
    this.keepPitch = Boolean(preserve)
    this.applyPlaybackRate(this.audio)
    if (this.fadingOut) this.applyPlaybackRate(this.fadingOut.audio)
    this.emit('state')
  }

  get isRemoteClock(): boolean {
    return Boolean(this.spotifyTrackId || this.ytWebviewVideoId)
  }

  get eqMode(): EqMode {
    return this.currentEqMode
  }

  private effectiveAudioPosition(): number {
    if (this.hls && this.audioLoad && !this.audioLoad.ready && this.audioLoad.pendingSeek !== undefined && this.audioLoad.pendingSeek !== null) {
      return this.audioLoad.pendingSeek
    }
    const raw = this.audio.currentTime || 0
    const target = this.audioSeekTarget
    if (target === null) return raw
    if (this.audio.src !== this.audioSeekSrc || this.audioSeekAt === 0) {
      this.audioSeekTarget = null
      this.audioSeekingPending = false
      return raw
    }
    const age = Date.now() - this.audioSeekAt
    const dur = this.duration
    if (!this.audio.seeking && !this.audioSeekingPending && dur > 0 && target >= dur - 0.5) {
      this.audioSeekTarget = null
      return raw
    }
    if (!this.audio.seeking && age >= 120 && raw >= target - 0.025) {
      this.audioSeekingPending = false
      this.audioSeekTarget = null
      return raw
    }
    if (this.audio.seeking || this.audioSeekingPending) {
      if (age > 3500) {
        this.audioSeekTarget = null
        this.audioSeekingPending = false
        return raw
      }
      return target
    }
    if (this.audio.paused) {
      if (raw < target && Math.abs(raw - target) <= 0.85) return target
      if (age >= 150) this.audioSeekTarget = null
      return raw
    }
    if (raw < target - 0.025 && age < 2200) {
      return target
    }
    this.audioSeekTarget = null
    return raw
  }

  get position() {
    if (this.spotifyTrackId) return this.spotifyPos
    if (this.ytWebviewVideoId) return this.ytWebviewPos
    return this.effectiveAudioPosition()
  }

  /** Sub-millisecond playback timestamp in ms, avoiding Zustand store polling jitter. */
  getPlaybackPositionMs(): number {
    if (this.spotifyTrackId) {
      let pos = this.spotifyPos
      const seekHold = this.spotifySeekTarget !== null && Date.now() - this.spotifySeekAt < 280
      if (this.spotifyPlaying && !this.spotifyWaiting && !seekHold && this.spotifyLastTickAt > 0) {
        const dt = (Date.now() - this.spotifyLastTickAt) / 1000
        if (dt > 0 && dt < 1.2) {
          pos += dt
          if (this.spotifyDur > 0 && pos > this.spotifyDur) pos = this.spotifyDur
        }
      }
      return Math.max(0, pos * 1000)
    }
    if (this.ytWebviewVideoId) {
      let pos = this.ytWebviewPos
      const seekHold = this.ytWebviewSeekTarget !== null && Date.now() - this.ytWebviewSeekAt < 350
      if (this.ytWebviewPlaying && !this.ytWebviewWaiting && !seekHold && this.ytWebviewLastTickAt > 0) {
        const dt = (Date.now() - this.ytWebviewLastTickAt) / 1000
        if (dt > 0 && dt < 1.2) {
          pos += dt * this.rate
          if (this.ytWebviewDur > 0 && pos > this.ytWebviewDur) pos = this.ytWebviewDur
        }
      }
      return Math.max(0, pos * 1000)
    }
    return Math.max(0, this.effectiveAudioPosition() * 1000)
  }

  get duration() {
    if (this.spotifyTrackId) return this.spotifyDur
    if (this.ytWebviewVideoId) return this.ytWebviewDur
    const d = this.audio.duration
    return Number.isFinite(d) ? d : 0
  }

  get buffered() {
    if (this.spotifyTrackId) return this.spotifyBuffered
    if (this.ytWebviewVideoId) return this.ytWebviewBuffered
    const b = this.audio.buffered
    const t = this.audio.currentTime
    for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 0.5 && b.end(i) >= t) return b.end(i)
    return 0
  }

  get playing() {
    if (this.spotifyTrackId) return this.spotifyPlaying
    if (this.ytWebviewVideoId) return this.ytWebviewPlaying
    return this.audioLoad !== null && !this.audio.paused
  }

  get waiting() {
    if (this.spotifyTrackId) return this.spotifyWaiting
    if (this.ytWebviewVideoId) return this.ytWebviewWaiting
    if (!this.audioLoad?.autoplay) return false
    if (!this.audioLoad.ready) return true
    if (this.audio.readyState < 3) {
      // Suppress transient Play/Pause loading flicker while seeking inside a buffered range.
      if (Date.now() - this.audioSeekAt < 350 && this.isBufferedAt(this.audio.currentTime)) return false
      return true
    }
    return false
  }
}

export const engine = new Engine()
