import { create } from 'zustand'
import { toast } from '../app/toast'
import { journal } from '../lib/journal'
import { debouncedSaver, loadJSON } from '../lib/persist'
import { useSettings } from '../lib/settings'
import { invoke, isTauri } from '../lib/tauri'
import * as sc from '../sc/api'
import type { ScPlaybackSource } from '../sc/playback'
import { describeScError, SC_UNREACHABLE, ScApiError } from '../sc/errors'
import * as vk from '../vk/api'
import { describeError, VkError } from '../vk/errors'
import { serviceOf, type ServiceId, type Track } from '../vk/models'
import { extractVideoId, resolveYouTubeStream } from '../youtube/api'
import { useYtLocal } from '../youtube/localStore'
import { useYtStreamMeta } from '../youtube/streamCache'
import { engine } from './engine'
import { dedupeAppend, heardBetween, heardEnough, needsFreshUrl, prevAction } from './logic'
import { clearPreload, clearPreloadExcept, syncNextPreload, takePreloadedSource } from './preload'
import * as Q from './queue'
import { isValidSavedTrack, packTracks, restoreQueue, type SavedTracks } from './savedQueue'
import { recordListening } from './stats'
import { beginWaveform, captureSource } from './waveform'

export interface QueueSource {
  kind: 'list' | 'mix'
  label?: string
  localPlaylistId?: string
  service?: ServiceId
  seed?: string
  contextUri?: string
  /** Only the SoundCloud home selection, never an ordinary playlist with the same title. */
  featureId?: string
}

interface SavedSession extends SavedTracks {
  order?: number[]
  lastVolume?: number
  pos: number
  position: number
  volume: number
  muted: boolean
  shuffle: boolean
  repeat: Q.RepeatMode
  source: QueueSource | null
}

export interface PlayListOptions {
  shuffle?: boolean
  source?: QueueSource
  startAt?: number
  paused?: boolean
}

export interface PlayerState {
  queue: Q.QueueState<Track> | null
  current: Track | null
  source: QueueSource | null
  isPlaying: boolean
  isLoading: boolean
  position: number
  duration: number
  buffered: number
  volume: number
  muted: boolean
  shuffle: boolean
  repeat: Q.RepeatMode
  history: Track[]
  /** Remote mode: the device this player steers, or null while it plays itself. */
  remoteName: string | null
  /** Remote mode: the tracks before and after the one that plays there (when that device says). */
  remoteNear: RemoteNear | null

  /** `startAt` (seconds) and `paused` start the first track somewhere other than the top, or without playing. */
  playList(tracks: Track[], index: number, opts?: PlayListOptions): void
  playMix(): Promise<void>
  playRadio(track: Track): Promise<void>
  toggle(): void
  play(): void
  pause(): void
  /** `autoplay` false: the next track is loaded paused (the person had paused the one that failed). */
  next(manual?: boolean, autoplay?: boolean): void
  /** `always`: the previous track even late in this one (a swipe), not a restart. */
  prev(always?: boolean): void
  seek(sec: number): void
  seekBy(delta: number): void
  setVolume(v: number): void
  nudgeVolume(delta: number): void
  toggleMute(): void
  toggleShuffle(): void
  cycleRepeat(): void
  playNext(tracks: Track[]): void
  addToQueue(tracks: Track[]): void
  removeFromQueue(orderPos: number): void
  moveInQueue(from: number, to: number): void
  /** Plays the queue entry at `orderPos` right after the current track (moved, not copied). */
  playNextFromQueue(orderPos: number): void
  jumpTo(orderPos: number): void
  updateTrack(key: string, patch: Partial<Track>): void
  clearHistory(): void
}

const isPlayable = (t: Track) => t.playable

/** What a press on the player means to someone else steering it (listening together). */
export type PlayerIntent = 'pick' | 'skip' | 'seek' | 'mode' | 'pause' | 'resume'
let guard: ((intent: PlayerIntent) => boolean) | null = null

/**
 * Lets the listen-together session see, refuse or reroute what the person does with the player:
 * a listener's seeks and skips are refused, their pause stays theirs, play catches up with the host,
 * and picking other music ends the session. `null` removes it.
 */
export function setPlayerGuard(g: ((intent: PlayerIntent) => boolean) | null) {
  guard = g
}
const allow = (intent: PlayerIntent) => !guard || guard(intent)

/** The position the audio is really at, without waiting for the next time update. */
export function livePosition(): number {
  const { current, position } = usePlayer.getState()
  // in remote mode this engine may still hold the same track, paused somewhere else
  if (remote) return position
  return activeLoad?.attached && activeLoad.key === current?.key ? engine.position : position
}

/** Whether `engine` is currently attached to `trackKey` (as opposed to still holding an outgoing track during load). */
export function isEngineAttachedTo(trackKey: string): boolean {
  const { current } = usePlayer.getState()
  return !remote && Boolean(activeLoad?.attached && activeLoad.key === trackKey && current?.key === trackKey)
}

/** Sub-millisecond playback timestamp in ms, guarded against reading an outgoing track from `engine` during track switches. */
export function livePlaybackPositionMs(trackKey?: string): number {
  const { current, position } = usePlayer.getState()
  if (trackKey && current?.key !== trackKey) return 0
  if (remote) return Math.max(0, position * 1000)
  return activeLoad?.attached && activeLoad.key === current?.key ? engine.getPlaybackPositionMs() : Math.max(0, position * 1000)
}

/** What a press means when another device plays and this one is its remote. */
export interface PlayerRemote {
  toggle(): void
  play(): void
  pause(): void
  next(): void
  /** `always`: the previous track even late in this one, not a restart (a swipe). */
  prev(always?: boolean): void
  seek(sec: number): void
  setVolume(v: number): void
  toggleShuffle(): void
  cycleRepeat(): void
  playList(tracks: Track[], index: number, opts?: PlayListOptions): void
  playMix(): void
}

/** The tracks around the one that plays: what a swipe would go to. */
export interface RemoteNear {
  prev: Track | null
  next: Track | null
}

/** What the steered device plays, as this player shows it. */
export interface RemoteView {
  name: string
  track: Track | null
  near?: RemoteNear | null
  position: number
  duration: number
  playing: boolean
  volume: number
  shuffle: boolean
  repeat: Q.RepeatMode
}

let remote: PlayerRemote | null = null
let beforeRemote: Pick<PlayerState, 'queue' | 'current' | 'source' | 'position' | 'duration' | 'volume' | 'muted' | 'shuffle' | 'repeat'> | null = null

export const remoteActive = () => remote !== null

export function nextPreloadTarget(q: Q.QueueState<Track> | null): Track | null {
  if (!q || q.repeat === 'one') return null
  const cur = Q.current(q)
  const nextQ = Q.next(q, isPlayable, false)
  if (!nextQ || nextQ.pos === q.pos) return null
  const t = Q.current(nextQ)
  return t && t.key !== cur?.key ? t : null
}

/**
 * Remote mode: another device plays, every press goes to `r`, and the player shows that device
 * (`showRemote`). This device's own audio stops; null brings its player back exactly as it was.
 */
export function setPlayerRemote(r: PlayerRemote | null) {
  if (r && !remote) {
    const s = usePlayer.getState()
    beforeRemote = { queue: s.queue, current: s.current, source: s.source, position: livePosition(), duration: s.duration, volume: s.volume, muted: s.muted, shuffle: s.shuffle, repeat: s.repeat }
    remote = r
    stopStreamWatch()
    // a load still on its way never starts, and this device's own audio stops for good
    activeLoad = null
    selectionToken++
    queueSession++
    pendingAdvance = null
    extendInFlight = null
    currentFullyLoaded = false
    clearPreload()
    engine.stop()
    usePlayer.setState({ isPlaying: false, isLoading: false, buffered: 0 })
  }
  if (!r && remote && beforeRemote) {
    const localState = beforeRemote
    beforeRemote = null
    remote = null
    usePlayer.setState({ ...localState, isPlaying: false, isLoading: false, remoteName: null, remoteNear: null, buffered: 0 })
    return
  }
  remote = r
}

export function showRemote(v: RemoteView) {
  if (!remote) return
  usePlayer.setState({
    remoteName: v.name,
    remoteNear: v.near ?? null,
    queue: null,
    source: null,
    current: v.track,
    position: v.position,
    duration: v.duration,
    buffered: 0,
    isPlaying: v.playing,
    isLoading: false,
    volume: v.volume,
    muted: v.volume === 0,
    shuffle: v.shuffle,
    repeat: v.repeat,
  })
}

interface TrackLoad {
  key: string
  startAt: number
  autoplay: boolean
  retried: boolean
  attached: boolean
}

let activeLoad: TrackLoad | null = null
let queueSession = 0
let selectionToken = 0

export interface ScFeature {
  id: string
  label: string
  tracks(): Promise<Track[]>
}

/** Use the same last-selection-wins guard as VK, but keep SC's finite list out of mix refill. */
export async function playScFeature(feature: ScFeature) {
  const token = ++selectionToken
  try {
    const tracks = await feature.tracks()
    if (token !== selectionToken) return
    if (!tracks.length) {
      toast('В подборке пока нет треков', 'info')
      return
    }
    usePlayer.getState().playList(tracks, 0, {
      shuffle: false,
      source: { kind: 'list', service: 'sc', label: feature.label, featureId: feature.id },
    })
  } catch (e) {
    if (token === selectionToken) toast(describeScError(e), 'error')
  }
}

let extendInFlight: { session: number; promise: Promise<void> } | null = null
let pendingAdvance: { session: number; manual: boolean; autoplay: boolean } | null = null
let currentFullyLoaded = false
const STREAM_TIMEOUT_MS = { vk: 20_000, sc: 15_000, youtube: 28_000 }
let streamWatch: ReturnType<typeof setTimeout> | undefined
function stopStreamWatch() {
  clearTimeout(streamWatch)
  streamWatch = undefined
}
let consecutiveFailures = 0
let volumeModified = false
let lastVolume = 0.8
/** How much of the current load was really heard: it reaches «Недавние» only past half. */
let heard = { key: '', seconds: 0, last: 0, recorded: false }
const sessionSaver = debouncedSaver('session', 1200)
const historySaver = debouncedSaver('history', 2000)
let historyCleared = false

export const usePlayer = create<PlayerState>((set, get) => {
  const currentLoad = () => !remote && activeLoad?.key === get().current?.key ? activeLoad : null
  const engineLoad = () => {
    const load = currentLoad()
    return load?.attached ? load : null
  }

  const stopLoaded = () => {
    activeLoad = null
    pendingAdvance = null
    stopStreamWatch()
    currentFullyLoaded = false
    clearPreload()
    engine.stop()
    set({ isPlaying: false, isLoading: false })
  }

  const replaceTrack = (track: Track) => {
    const q = get().queue
    if (!q) return
    // Refresh only this occurrence. Two copies can carry different playlist IDs.
    const items = q.items.slice()
    items[q.order[q.pos]] = track
    const cur = get().current
    set({ queue: { ...q, items }, current: cur && cur.key === track.key ? track : cur })
  }

  const syncPreload = () => {
    if (!remote && currentFullyLoaded) syncNextPreload(nextPreloadTarget(get().queue))
  }

  const extendMixIfNeeded = (): Promise<void> => {
    const { source, queue } = get()
    if (source?.kind !== 'mix' || !queue || Q.hasUpcoming(queue, isPlayable, 4)) return Promise.resolve()
    if (source.service === 'spotify' && !source.seed) return Promise.resolve()
    if (extendInFlight && extendInFlight.session === queueSession) return extendInFlight.promise
    const session = queueSession
    let promise!: Promise<void>
    promise = (async () => {
      try {
        let incoming: Track[] = []
        if (source.service === 'spotify' && source.seed) {
          const sp = await import('../spotify/api')
          incoming = await sp.getTrackRadio(source.seed)
        } else if (source.service === 'youtube') {
          const curTrack = get().current
          const seedVideoId =
            (curTrack && serviceOf(curTrack) === 'youtube' ? extractVideoId(curTrack) : null) || source.seed || null
          if (seedVideoId) {
            const cached = useYtStreamMeta.getState().getValid(seedVideoId)
            const resolved =
              cached ?? (await resolveYouTubeStream({ key: `yt_${seedVideoId}`, youtubeId: seedVideoId }))
            incoming = resolved.related
          }
        } else {
          incoming = await vk.getStreamMix(20)
        }
        if (queueSession !== session) return
        const q = get().queue
        if (!q) return
        const more = dedupeAppend(q.items, incoming.filter(isPlayable))
        if (more.length) {
          set({ queue: Q.append(q, more) })
          syncPreload()
        }
        const adv = pendingAdvance
        if (adv && adv.session === session) {
          pendingAdvance = null
          const curQ = get().queue
          const n2 = curQ && Q.next(curQ, isPlayable, adv.manual)
          if (n2 === curQ && curQ) {
            engine.seek(0)
            setPlayback(adv.autoplay)
          } else if (n2) {
            set({ queue: n2 })
            void loadCurrent(adv.autoplay)
          } else {
            set({ isLoading: false })
          }
        }
      } catch {
        if (queueSession === session) journal('player', `${source.service ?? 'vk'} mix replenishment failed`)
        if (pendingAdvance?.session === session) {
          pendingAdvance = null
          set({ isLoading: false })
        }
        // the mix simply ends when upstream stops answering
      } finally {
        if (extendInFlight?.promise === promise) extendInFlight = null
      }
    })()
    extendInFlight = { session, promise }
    return promise
  }

  const watchStream = (load: TrackLoad, t: Track) => {
    const service = serviceOf(t)
    if (service === 'spotify' || streamWatch !== undefined || !load.autoplay || !engine.waiting) return
    streamWatch = setTimeout(() => {
      streamWatch = undefined
      if (engineLoad() !== load || !load.autoplay || !engine.waiting) return
      journal('player', `${service}: audio stalled beyond the loading timeout`)
      const position = engine.position
      if (!load.retried && (service === 'vk' || position > load.startAt + 0.5)) {
        clearPreload()
        void loadCurrent(true, position, true)
      } else {
        onFailure(
          t,
          service === 'sc'
            ? SC_UNREACHABLE
            : service === 'youtube'
              ? 'Поток YouTube не отвечает. Проверьте подключение к интернету.'
              : 'Поток VK не отвечает. Проверьте подключение к интернету.',
        )
      }
    }, STREAM_TIMEOUT_MS[service])
  }

  /** Why a SoundCloud track got no stream link, in the person's words. */
  const scLinkFailure = (e: unknown): string => {
    const err = ScApiError.from(e)
    if (err.kind === 'signedOut') return 'Войдите в SoundCloud, чтобы слушать этот трек'
    if (err.kind === 'invalid') return 'Доступно только в SoundCloud'
    if (err.kind === 'http') return describeScError(err)
    return describeScError(err)
  }

  const loadCurrent = async (autoplay: boolean, startAt = 0, retried = false, overlapSec = 0) => {
    const q = get().queue
    const t = q && Q.current(q)
    if (!t) {
      stopLoaded()
      set({ current: null, position: 0, duration: 0, buffered: 0 })
      return
    }
    const intent: TrackLoad = { key: t.key, startAt, autoplay, retried, attached: false }
    activeLoad = intent
    currentFullyLoaded = false
    stopStreamWatch()
    clearPreloadExcept(t.key)
    set({ current: t, position: startAt, duration: t.duration, buffered: 0, isPlaying: false, isLoading: autoplay })
    let track = t
    let scSource: ScPlaybackSource | undefined
    const service = serviceOf(t)
    const preloaded = service === 'spotify' || retried ? null : takePreloadedSource(t)
    // Stop the outgoing stream BEFORE starting the incoming track's waveform capture so
    // engine.stop() -> clearWaveformCapture() never wipes the new Capture instance.
    const needsVkLink = service === 'vk' && (retried || needsFreshUrl(t, Date.now()))
    if (
      overlapSec === 0 &&
      ((service === 'sc' && !preloaded?.scSource) ||
        (service === 'youtube' && !preloaded?.url) ||
        (needsVkLink && !preloaded?.url))
    ) {
      engine.stop()
    }
    beginWaveform(t.key, t.duration)
    if (service === 'spotify') {
      const spId = t.spotifyId || (t.url?.startsWith('spotify:track:') ? t.url.slice('spotify:track:'.length) : '')
      if (spId) track = { ...t, url: `spotify:track:${spId}`, urlFetchedAt: Date.now() }
    } else if (service === 'youtube') {
      try {
        const ytStream = await resolveYouTubeStream(t, retried)
        if (activeLoad !== intent) return
        const streamUrl = ytStream.audioUrl || ytStream.hlsUrl || ''
        const resolvedDuration = ytStream.durationSec > 0 ? ytStream.durationSec : t.duration
        track = {
          ...t,
          url: streamUrl,
          duration: resolvedDuration,
          isLive: ytStream.isLive || t.isLive,
          urlFetchedAt: ytStream.fetchedAt,
        }
        replaceTrack(track)
        if (resolvedDuration > 0 && resolvedDuration !== get().duration) {
          set({ duration: resolvedDuration })
        }
        useYtLocal.getState().recordWatch(track)
      } catch (e) {
        if (activeLoad !== intent) return
        journal('player', 'youtube: stream lookup failed')
        const msg = e instanceof Error ? e.message : String(e)
        const text = /[а-яё]/i.test(msg) ? msg : 'Не удалось получить поток видео YouTube'
        const stopQueue = /проверку «что вы не бот»|требует вход или подтверждение аккаунта|войдите через «alcyrel мост»/i.test(text)
        onFailure(t, text, intent.autoplay, stopQueue)
        return
      }
    } else if (service === 'sc') {
      if (preloaded?.scSource) {
        scSource = preloaded.scSource
        track = { ...t, url: scSource.url, urlFetchedAt: preloaded.fetchedAt }
        replaceTrack(track)
      } else {
        try {
          scSource = await sc.streamSource(t)
          if (activeLoad !== intent) return
          track = { ...t, url: scSource.url, urlFetchedAt: Date.now() }
          replaceTrack(track)
        } catch (e) {
          if (activeLoad !== intent) return
          const scErr = ScApiError.from(e)
          journal('player', `sc: stream lookup failed (${scErr.kind})`)
          onFailure(t, scLinkFailure(e), intent.autoplay, scErr.kind === 'signedOut')
          return
        }
      }
    } else if (needsVkLink) {
      if (preloaded?.url) {
        track = { ...t, url: preloaded.url, urlFetchedAt: preloaded.fetchedAt }
        replaceTrack(track)
      } else {
        try {
          const [fresh] = await vk.getByIds([t])
          if (activeLoad !== intent) return
          if (fresh) {
            track = { ...t, url: fresh.url, urlFetchedAt: fresh.urlFetchedAt, playable: fresh.playable, liked: fresh.liked || t.liked }
            replaceTrack(track)
          } else if (retried) {
            onFailure(t, undefined, intent.autoplay)
            return
          }
        } catch (e) {
          if (activeLoad !== intent) return
          const vkErr = VkError.from(e)
          journal('player', 'vk: fresh link lookup failed')
          if (vkErr.isAuth) {
            onFailure(t, 'Сессия VK закончилась — войдите снова', intent.autoplay, true)
            return
          }
          if (retried) {
            onFailure(t, undefined, intent.autoplay)
            return
          }
        }
      }
    }
    if (activeLoad !== intent) return
    if (!track.url || !track.playable) {
      journal('player', `${service}: no playable stream at queue position ${(q?.pos ?? 0) + 1}`)
      onFailure(track, 'Трек недоступен в вашем регионе или удалён', intent.autoplay)
      return
    }
    heard = { key: track.key, seconds: 0, last: intent.startAt, recorded: false }
    const src = get().source
    const spotifyOptions =
      service === 'spotify'
        ? {
            spotifyContextUri: src?.service === 'spotify' ? src.contextUri : undefined,
            spotifyAlbumId: track.album?.spotifyId,
            spotifyUid: track.spotifyUid,
            spotifyTitle: track.title,
            spotifyDuration: track.duration,
          }
        : undefined
    let playUrl = track.url
    let rawUrl: string | undefined
    if (
      isTauri() &&
      service !== 'spotify' &&
      !scSource?.drm &&
      playUrl &&
      !playUrl.toLowerCase().includes('.m3u8') &&
      !playUrl.startsWith('blob:') &&
      !playUrl.startsWith('yt-webview:') &&
      !/^http:\/\/ytstream\.localhost\/|^ytstream:\/\//i.test(playUrl)
    ) {
      const candidate = playUrl
      const registered = await invoke<string>('audio_stream_register', { url: candidate }).catch((err: unknown) => {
        journal('player', `${service}: audio_stream_register failed (${err instanceof Error ? err.message : String(err)})`)
        return candidate
      })
      if (activeLoad !== intent) return
      if (typeof registered === 'string' && registered && registered !== candidate) {
        playUrl = registered
        rawUrl = candidate
      }
    }
    if (intent.autoplay && overlapSec > 0) engine.prepareCrossfade(overlapSec)
    intent.attached = true
    const streamOpts = scSource
      ? { drm: scSource.drm, waveformUrl: scSource.waveformUrl, ...(rawUrl ? { rawUrl } : {}) }
      : spotifyOptions
        ? spotifyOptions
        : rawUrl
          ? { rawUrl }
          : undefined
    try {
      engine.load(playUrl, intent.startAt, intent.autoplay, streamOpts)
    } catch {
      if (activeLoad !== intent) return
      journal('player', `${service}: could not initialize audio source`)
      onFailure(track, undefined, intent.autoplay)
      return
    }
    if (activeLoad !== intent) return
    watchStream(intent, track)
    void extendMixIfNeeded()
  }

  /** `autoplay`: false when the person paused while it loaded — the next track waits too. */
  const onFailure = (t: Track, reason?: string, autoplay = true, authFailure = false) => {
    stopLoaded()
    if (authFailure && reason) {
      consecutiveFailures = 0
      toast(reason, 'error')
      return
    }
    if (serviceOf(t) === 'spotify') {
      toast(reason ?? 'Spotify не запустил трек. Нажмите «Воспроизвести», чтобы повторить попытку.', 'error')
      return
    }
    consecutiveFailures++
    if (consecutiveFailures >= 5) {
      journal('player', 'five tracks in a row failed, stopping')
      consecutiveFailures = 0
      toast(
        serviceOf(t) === 'sc'
          ? 'SoundCloud не отдаёт звук — проверьте подключение к интернету'
          : serviceOf(t) === 'youtube'
            ? reason ?? 'YouTube не отдаёт поток видео — проверьте подключение к интернету'
            : 'VK не отдаёт треки. Проверьте интернет и подписку',
        'error',
      )
      return
    }
    toast(reason ?? `Не получилось включить «${t.title}»`, 'error')
    advance(true, autoplay)
  }

  const setPlayback = (autoplay: boolean) => {
    const waitingNext = pendingAdvance?.session === queueSession ? pendingAdvance : null
    if (waitingNext) waitingNext.autoplay = autoplay
    const load = currentLoad()
    if (load) load.autoplay = autoplay
    if (!autoplay) {
      stopStreamWatch()
      engine.pause()
      set({ isLoading: false })
    } else if (load?.attached && (!waitingNext || engine.playing)) {
      engine.play()
      const cur = get().current
      if (cur && activeLoad === load) watchStream(load, cur)
    } else if ((load && !load.attached) || waitingNext) {
      set({ isLoading: true })
    } else {
      void loadCurrent(true, get().position)
    }
  }

  const advance = (manual: boolean, autoplay: boolean, overlapSec = 0) => {
    const q = get().queue
    if (!q || (manual && !allow('skip'))) return
    const n = Q.next(q, isPlayable, manual)
    if (!n) {
      if (get().source?.kind === 'mix') {
        if (!pendingAdvance || pendingAdvance.session !== queueSession) {
          pendingAdvance = { session: queueSession, manual, autoplay }
        } else {
          if (manual) pendingAdvance.manual = true
          if (!autoplay) pendingAdvance.autoplay = false
        }
        set({ isLoading: pendingAdvance.autoplay })
        void extendMixIfNeeded()
      } else if (engineLoad()) {
        setPlayback(false)
        heard = { key: heard.key, seconds: 0, last: 0, recorded: false }
        engine.seek(0)
      }
      return
    }
    if (n === q) {
      heard = { key: heard.key, seconds: 0, last: 0, recorded: false }
      engine.seek(0)
      setPlayback(autoplay)
      return
    }
    if (n.pos === q.pos && !engineLoad()) return
    pendingAdvance = null
    set({ queue: n })
    void loadCurrent(autoplay, 0, false, overlapSec)
  }

  // Engine → store
  engine.onSource = captureSource
  engine.onSpotifyMismatch = () => {
    if (!engineLoad()) return
    stopLoaded()
    toast('Spotify запустил другой трек. Нажмите «Воспроизвести», чтобы повторить попытку.', 'error')
  }
  const addToHistory = (t: Track) => {
    if (get().history[0]?.key === t.key) return
    const history = [t, ...get().history.filter((h) => h.key !== t.key)].slice(0, 200)
    set({ history })
    historySaver.save(history)
  }

  engine.on('time', () => {
    const load = engineLoad()
    if (!load) return
    const st = get()
    const position = engine.position
    const duration = engine.duration || st.current?.duration || 0
    const buffered = engine.buffered
    if (position !== st.position || duration !== st.duration || buffered !== st.buffered) {
      set({ position, duration, buffered })
    }
    const cur = st.current
    if (!cur || cur.key !== heard.key) return
    const elapsed = engine.playing ? heardBetween(heard.last, position) : 0
    if (engine.playing) {
      heard.seconds += elapsed
      if (load.retried && !engine.waiting && (heard.seconds > 2 || Math.abs(position - load.startAt) > 2)) {
        load.retried = false
      }
    }
    heard.last = position
    const counted = !heard.recorded && heardEnough(heard.seconds, duration)
    recordListening(serviceOf(cur), elapsed, counted, undefined, cur)
    if (counted) {
      heard.recorded = true
      addToHistory(cur)
    }
    const crossfade = useSettings.getState().crossfade ?? 0
    const realDur = engine.duration
    if (
      crossfade > 0 &&
      load.autoplay &&
      engine.playing &&
      serviceOf(cur) !== 'spotify' &&
      serviceOf(cur) !== 'youtube' &&
      get().repeat !== 'one' &&
      realDur >= Math.max(15, crossfade * 2)
    ) {
      const rem = realDur - position
      if (rem > 0.15 && rem <= crossfade) {
        const nextTrack = nextPreloadTarget(get().queue)
        if (nextTrack && serviceOf(nextTrack) !== 'spotify' && serviceOf(nextTrack) !== 'youtube') {
          advance(false, true, rem)
        }
      }
    }
  })
  engine.onYtWebviewUserToggle = (playing) => {
    const load = engineLoad()
    if (!load) return
    if (playing) {
      if (!allow('resume')) {
        engine.pause()
        return
      }
      load.autoplay = true
      const cur = get().current
      if (engine.waiting && cur) watchStream(load, cur)
      else stopStreamWatch()
      set({ isPlaying: engine.playing, isLoading: engine.waiting })
    } else {
      if (!allow('pause')) return
      load.autoplay = false
      stopStreamWatch()
      set({ isPlaying: false, isLoading: false })
    }
  }
  engine.on('state', () => {
    if (engineLoad()) set({ isPlaying: engine.playing })
  })
  engine.on('loading', () => {
    const load = engineLoad()
    if (!load) return
    const waiting = engine.waiting
    set({ isLoading: load.autoplay && waiting })
    const cur = get().current
    if (!waiting) stopStreamWatch()
    else if (cur) watchStream(load, cur)
    if (!waiting && engine.playing && cur) {
      consecutiveFailures = 0
      if (load.retried && (heard.seconds > 2 || engine.position > load.startAt + 2)) {
        load.retried = false
      }
    }
  })
  engine.on('buffered', () => {
    if (!engineLoad()) return
    currentFullyLoaded = true
    syncPreload()
  })
  engine.on('ended', () => {
    if (!engineLoad()?.autoplay) return
    const { queue, source } = get()
    if (source?.kind === 'mix' && queue && !Q.next(queue, isPlayable, false)) {
      const wanted = pendingAdvance
      stopLoaded()
      set({ position: 0, buffered: 0 })
      pendingAdvance = wanted
    }
    advance(false, true)
  })
  engine.on('error', () => {
    const load = engineLoad()
    const t = get().current
    if (!t || !load) return
    const service = serviceOf(t)
    const detail = (engine.lastError || 'unknown').replace(/\b(?:https?|blob|data):\S+/gi, '[url]')
    const blocked = engine.lastErrorKind === 'blocked'
    const fatal = engine.lastErrorKind === 'fatal'
    const outcome = blocked || fatal || (load.retried && service === 'spotify') ? 'kept selection' : load.retried ? 'advance after failure' : 'retrying current track'
    journal('player', `${service}: playback error at queue position ${(get().queue?.pos ?? 0) + 1}: ${detail} (${outcome})`)
    if (blocked) {
      stopLoaded()
      toast('Воспроизведение не запустилось. Нажмите «Воспроизвести», чтобы повторить попытку.', 'error')
      return
    }
    const localizedReason =
      service === 'spotify' && engine.lastError
        ? /SIGNED_OUT/i.test(engine.lastError)
          ? 'Сессия Spotify закончилась — войдите в аккаунт снова'
          : /[а-яё]/i.test(engine.lastError)
            ? engine.lastError
            : undefined
        : service === 'youtube' && engine.lastError && /[а-яё]/i.test(engine.lastError)
          ? engine.lastError
          : undefined
    if (fatal) {
      const stopQueue =
        service === 'youtube' &&
        Boolean(localizedReason && /требует повторный вход|alcyrel мост/i.test(localizedReason))
      onFailure(t, localizedReason, load.autoplay, stopQueue)
      return
    }
    if (!load.retried) {
      clearPreload()
      void loadCurrent(load.autoplay, engine.position, true)
      return
    }
    onFailure(t, localizedReason, load.autoplay)
  })

  return {
    queue: null,
    current: null,
    source: null,
    isPlaying: false,
    isLoading: false,
    position: 0,
    duration: 0,
    buffered: 0,
    volume: 0.8,
    muted: false,
    shuffle: false,
    repeat: 'off',
    history: [],
    remoteName: null,
    remoteNear: null,

    playList(tracks, index, opts) {
      if (remote) return remote.playList(tracks, index, opts)
      if (!tracks.length || !allow('pick')) return
      const shuffle = opts?.shuffle ?? get().shuffle
      const start = opts?.shuffle ? Math.floor(Math.random() * tracks.length) : index
      let queue = Q.createQueue(tracks, start, shuffle, get().repeat)
      const first = Q.current(queue)
      if (first && !first.playable) {
        const n = Q.next(queue, isPlayable, true) ?? Q.next({ ...queue, repeat: 'all' }, isPlayable, true)
        if (!n) {
          toast('В этом списке нет доступных треков', 'error')
          return
        }
        queue = { ...n, repeat: queue.repeat }
      }
      selectionToken++
      queueSession++
      pendingAdvance = null
      extendInFlight = null
      consecutiveFailures = 0
      set({ queue, shuffle, source: opts?.source ?? { kind: 'list' } })
      void loadCurrent(!opts?.paused, opts?.startAt ?? 0)
    },

    async playMix() {
      if (remote) return remote.playMix()
      const token = ++selectionToken
      try {
        const tracks = await vk.getStreamMix(20)
        if (token !== selectionToken) return
        if (!tracks.length) {
          toast('VK не вернул треки для микса. Попробуйте ещё раз.', 'error')
          return
        }
        get().playList(tracks, 0, { shuffle: false, source: { kind: 'mix', label: 'VK Микс', service: 'vk' } })
      } catch (e) {
        if (token === selectionToken) toast(describeError(e), 'error')
      }
    },

    async playRadio(track) {
      if (remote) return
      if (serviceOf(track) === 'youtube') {
        const vid = extractVideoId(track)
        if (!vid) {
          toast('Для этого видео радио недоступно', 'info')
          return
        }
        const token = ++selectionToken
        try {
          const resolved = await resolveYouTubeStream(track)
          if (token !== selectionToken) return
          const list = dedupeAppend([track], resolved.related)
          get().playList([track, ...list], 0, {
            shuffle: false,
            source: { kind: 'mix', label: `Микс · ${track.title}`, service: 'youtube', seed: vid },
          })
        } catch (e) {
          if (token === selectionToken) {
            toast(e instanceof Error ? e.message : 'Не удалось запустить микс по видео', 'error')
          }
        }
        return
      }
      const id = track.spotifyId
      if (!id) {
        toast('Для этого трека радио недоступно', 'info')
        return
      }
      const token = ++selectionToken
      try {
        const sp = await import('../spotify/api')
        const radio = await sp.getTrackRadio(`spotify:track:${id}`)
        if (token !== selectionToken) return
        const list = dedupeAppend([track], radio)
        get().playList([track, ...list], 0, {
          shuffle: false,
          source: { kind: 'mix', label: `Радио · ${track.title}`, service: 'spotify', seed: `spotify:track:${id}` },
        })
      } catch (e) {
        if (token === selectionToken) toast(e instanceof Error ? e.message : 'Не удалось запустить радио по треку', 'error')
      }
    },

    toggle() {
      if (remote) return remote.toggle()
      const { current, isPlaying } = get()
      if (!current) return
      const load = currentLoad()
      const waitingNext = pendingAdvance?.session === queueSession ? pendingAdvance : null
      const playing = waitingNext && !engine.playing
        ? waitingNext.autoplay
        : isPlaying || Boolean(load?.autoplay && (!load.attached || engine.waiting))
      if (allow(playing ? 'pause' : 'resume')) {
        selectionToken++
        setPlayback(!playing)
      }
    },

    play() {
      if (remote) return remote.play()
      if (get().current && allow('resume')) setPlayback(true)
    },

    pause() {
      if (remote) return remote.pause()
      if (allow('pause')) {
        selectionToken++
        setPlayback(false)
      }
    },

    next(manual = true, autoplay = true) {
      if (remote) return remote.next()
      if (manual) selectionToken++
      advance(manual, autoplay)
    },

    prev(always = false) {
      if (remote) return remote.prev(always)
      const q = get().queue
      if (!q || !allow('skip')) return
      selectionToken++
      pendingAdvance = null
      if (!always && prevAction(livePosition()) === 'restart') {
        get().seek(0)
        return
      }
      const p = Q.prev(q, isPlayable)
      if (!p) {
        get().seek(0)
        return
      }
      set({ queue: p })
      void loadCurrent(true)
    },

    seek(sec) {
      if (!Number.isFinite(sec)) return
      const { current, duration } = get()
      sec = Math.max(0, duration > 0 ? Math.min(sec, duration) : sec)
      if (remote) {
        set({ position: sec })
        return remote.seek(sec)
      }
      if (!current || !allow('seek')) return
      const load = currentLoad()
      if (load && !load.attached) load.startAt = sec
      set({ position: sec })
      if (load?.attached) {
        heard.last = sec
        engine.seek(sec)
      }
    },

    seekBy(delta) {
      const d = get().duration || get().current?.duration || 0
      const target = Math.max(0, livePosition() + delta)
      get().seek(d > 0 ? Math.min(target, Math.max(0, d - 1)) : target)
    },

    setVolume(v) {
      if (!Number.isFinite(v)) return
      const volume = Math.min(1, Math.max(0, v))
      if (remote) {
        set({ volume })
        return remote.setVolume(volume)
      }
      volumeModified = true
      if (volume > 0) lastVolume = volume
      set({ volume, muted: volume === 0 })
      engine.setVolume(volume, get().muted)
    },

    nudgeVolume(delta) {
      get().setVolume(get().volume + delta)
    },

    toggleMute() {
      if (remote) return
      if (get().volume === 0) return get().setVolume(lastVolume)
      volumeModified = true
      const muted = !get().muted
      set({ muted })
      engine.setVolume(get().volume, muted)
    },

    toggleShuffle() {
      if (remote) return remote.toggleShuffle()
      if (!allow('mode')) return
      const shuffle = !get().shuffle
      const q = get().queue
      set({ shuffle, queue: q ? Q.setShuffle(q, shuffle) : q })
      syncPreload()
    },

    cycleRepeat() {
      if (remote) return remote.cycleRepeat()
      if (!allow('mode')) return
      const order: Q.RepeatMode[] = ['off', 'all', 'one']
      const repeat = order[(order.indexOf(get().repeat) + 1) % order.length]
      const q = get().queue
      set({ repeat, queue: q ? { ...q, repeat } : q })
      syncPreload()
    },

    playNext(tracks) {
      if (remote) return toast('Очередь на другом устройстве отсюда пока не меняется', 'info')
      const q = get().queue
      if (!q || !q.order.length) return get().playList(tracks, 0)
      set({ queue: Q.insertNext(q, tracks) })
      syncPreload()
      toast(tracks.length > 1 ? `${tracks.length} треков будут следующими` : 'Будет следующим', 'queue')
    },

    addToQueue(tracks) {
      if (remote) return toast('Очередь на другом устройстве отсюда пока не меняется', 'info')
      const q = get().queue
      if (!q || !q.order.length) return get().playList(tracks, 0)
      set({ queue: Q.append(q, tracks) })
      syncPreload()
      toast('Добавлено в очередь', 'queue')
    },

    removeFromQueue(orderPos) {
      if (remote) return
      const q = get().queue
      if (!q) return
      const wasCurrent = orderPos === q.pos
      const autoplay = currentLoad()?.autoplay ?? false
      const n = Q.removeAt(q, orderPos)
      set({ queue: n.order.length ? n : null })
      if (wasCurrent || !n.order.length) {
        pendingAdvance = null
        void loadCurrent(autoplay)
      }
      else syncPreload()
    },

    moveInQueue(from, to) {
      if (remote) return
      const q = get().queue
      if (q) {
        set({ queue: Q.move(q, from, to) })
        syncPreload()
      }
    },

    playNextFromQueue(orderPos) {
      if (remote) return
      const q = get().queue
      if (!q || orderPos === q.pos) return
      set({ queue: Q.moveNext(q, orderPos) })
      syncPreload()
      toast('Будет следующим', 'queue')
    },

    jumpTo(orderPos) {
      if (remote) return
      const q = get().queue
      if (!q || !Number.isInteger(orderPos) || !q.items[q.order[orderPos]]?.playable || !allow('pick')) return
      selectionToken++
      pendingAdvance = null
      set({ queue: { ...q, pos: orderPos } })
      void loadCurrent(true)
    },

    updateTrack(key, patch) {
      const q = get().queue
      const cur = get().current
      set({
        queue: q ? { ...q, items: q.items.map((t) => (t.key === key ? { ...t, ...patch } : t)) } : q,
        current: cur && cur.key === key ? { ...cur, ...patch } : cur,
        history: get().history.map((t) => (t.key === key ? { ...t, ...patch } : t)),
      })
    },

    clearHistory() {
      historyCleared = true
      set({ history: [] })
      historySaver.save([])
      historySaver.flush()
    },
  }
})

function snapshot(): SavedSession {
  const s = usePlayer.getState()
  const q = s.queue
  return {
    ...(q ? packTracks(q.items) : { tracks: [] }),
    order: q?.order,
    pos: q?.pos ?? 0,
    lastVolume,
    position: s.position,
    volume: s.volume,
    muted: s.muted,
    shuffle: s.shuffle,
    repeat: s.repeat,
    source: s.source,
  }
}

/** Restores the last session (paused) and starts persisting changes. Call once. */
export async function initPlayer() {
  const [saved, history] = await Promise.all([loadJSON<SavedSession>('session'), loadJSON<Track[]>('history')])
  if (!historyCleared && Array.isArray(history)) {
    const validHistory = history.filter(isValidSavedTrack)
    if (validHistory.length) {
      const existing = usePlayer.getState().history
      const seen = new Set(existing.map((h) => h.key))
      const merged = [...existing, ...validHistory.filter((h) => !seen.has(h.key))].slice(0, 200)
      usePlayer.setState({ history: merged })
    }
  }
  const restoredVolume = Number.isFinite(saved?.volume) ? Math.min(1, Math.max(0, saved!.volume)) : undefined
  const restoredMuted = typeof saved?.muted === 'boolean' ? saved.muted : undefined
  if (!volumeModified && !remote && (restoredVolume !== undefined || restoredMuted !== undefined)) {
    lastVolume = restoredVolume || (saved?.lastVolume && saved.lastVolume > 0 && saved.lastVolume <= 1 ? saved.lastVolume : 0.8)
    usePlayer.setState({
      ...(restoredVolume !== undefined ? { volume: restoredVolume } : {}),
      muted: restoredVolume === 0 || restoredMuted === true,
    })
  }
  const st = usePlayer.getState()
  const queue = saved && !st.queue && !st.current && !remote ? restoreQueue(saved) : null
  // The app can already accept playback commands while the persisted state is being read.
  if (queue && saved) {
    const track = Q.current(queue)
    const source: QueueSource | null = saved.source?.kind === 'mix' && saved.source.service === 'spotify' && !saved.source.seed
      ? { ...saved.source, kind: 'list', label: 'Spotify' }
      : saved.source
    usePlayer.setState({
      queue,
      current: track,
      position: Number.isFinite(saved.position) ? Math.max(0, saved.position) : 0,
      duration: track?.duration ?? 0,
      shuffle: queue.shuffle,
      repeat: queue.repeat,
      source,
    })
  }
  engine.setVolume(usePlayer.getState().volume ?? st.volume, usePlayer.getState().muted)

  let lastKey = ''
  let lastSave = 0
  usePlayer.subscribe((s, prev) => {
    // what another device plays is never saved as this device's session
    if (remote) return
    const now = Date.now()
    const important = (s.current?.key ?? '') !== lastKey || s.isPlaying !== prev.isPlaying || s.queue !== prev.queue ||
      s.volume !== prev.volume || s.muted !== prev.muted || s.repeat !== prev.repeat ||
      (!s.isPlaying && s.position !== prev.position)
    if (important || now - lastSave > 15000) {
      lastKey = s.current?.key ?? ''
      lastSave = now
      sessionSaver.save(snapshot())
    }
  })
  window.addEventListener('beforeunload', () => {
    if (!remote) sessionSaver.save(snapshot())
    sessionSaver.flush()
    historySaver.flush()
  })
}
