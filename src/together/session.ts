import { create } from 'zustand'
import { useRouter } from '../app/router'
import { useSession } from '../app/session'
import { toast } from '../app/toast'
import { journal } from '../lib/journal'
import { livePosition, setPlayerGuard, usePlayer, type PlayerIntent } from '../player/store'
import * as sc from '../sc/api'
import { ScApiError } from '../sc/errors'
import { useScSession } from '../sc/session'
import * as sp from '../spotify/api'
import { releaseSpotifyPlayback, spotifyControl, spotifyPosition, useSpotify, type SpotifyTrack } from '../spotify/runtime'
import { useSpotifySession } from '../spotify/session'
import * as vk from '../vk/api'
import { isLocalTrack, serviceOf, type Track } from '../vk/models'
import { extractVideoId, resolveYouTubeStream } from '../youtube/api'
import { ytVideoToTrack } from '../youtube/normalize'
import { useYtSession } from '../youtube/session'
import { bestOffset, type ClockSample } from './clock'
import { generateCode, normalizeCode, roomIdFor } from './code'
import { decide, expectedPosition, sameSongAs, wireKey, type FollowAction, type HostState } from './follow'
import { MAX_LISTENERS, isResolvable, parseMessage, type ListenerState, type Message, type Role, type WireService, type WireTrack } from './protocol'
import { RateLimit, admit } from './rules'
import { openRelays } from './relay'
import type { OpenTransport, Transport, TransportEvents } from './transport'

/**
 * Listening together across VK Music, SoundCloud, Spotify, and YouTube.
 * The host's player is the source of truth: every change (track, play/pause, seek) and a
 * heartbeat every 5 s go to listeners, who play the exact same track on the same platform.
 */

export type TogetherError = 'code' | 'relays' | 'nobody' | 'full' | 'friends' | 'closed'

export const TOGETHER_ERRORS: Record<TogetherError, string> = {
  code: 'Код — 16 букв и цифр, как в приглашении',
  relays: 'Не удалось подключиться к комнате. Проверьте интернет и попробуйте снова.',
  nobody: 'По этому коду никого нет — проверьте код или попросите ведущего начать заново',
  full: 'Комната заполнена: уже 5 слушателей',
  friends: 'Не удалось подтвердить друзей VK. Проверьте подключение и список друзей.',
  closed: 'Друг уже закрыл комнату или сейчас недоступен.',
}

export const SERVICE_LABELS: Record<WireService, string> = {
  vk: 'VK Музыка',
  sc: 'SoundCloud',
  spotify: 'Spotify',
  youtube: 'YouTube',
}

export interface Listener {
  peer: string
  name: string
  state: ListenerState
}

export interface TogetherState {
  phase: 'idle' | 'connecting' | 'live' | 'reconnecting'
  role: Role | null
  code: string | null
  friendsOnly: boolean
  /** Unified room: linked VK friends can also see this room and join without entering the code. */
  friendsAccess: boolean
  hostName: string | null
  listeners: Listener[]
  error: TogetherError | null
  /** Hosting with no relay reachable: nobody can find the session right now. */
  offline: boolean
  /** Listening: the host's current track cannot be played here. */
  unavailable: boolean
  /** Listening: why the host's track could not be played (`needs-auth` => prompt to connect platform). */
  unavailableReason: 'needs-auth' | 'unavailable' | null
  /** Listening: which platform the host's current unavailable track belongs to. */
  unavailableService: WireService | null
}

const IDLE: Omit<TogetherState, 'error'> = {
  phase: 'idle',
  role: null,
  code: null,
  friendsOnly: false,
  friendsAccess: false,
  hostName: null,
  listeners: [],
  offline: false,
  unavailable: false,
  unavailableReason: null,
  unavailableService: null,
}

export const useTogether = create<TogetherState>(() => ({ ...IDLE, error: null }))

let openTransport: OpenTransport = openRelays
/** Tests and the browser demo can put another network underneath. */
export const setTransportFactory = (f: OpenTransport) => void (openTransport = f)

const HEARTBEAT_MS = 5000
const NOBODY_MS = 20_000
const LOST_MS = 30_000
const SETTLE_MS = 1500
const CLOCK_EVERY_MS = 30_000
const RELAY_CHECK_MS = 15_000
/** How far the host's position may move on its own between updates before it counts as a seek. */
const SEEK_JUMP = 1.5
/** The host plays, the listener should too, and nothing has been heard for this long: load the track again. */
const SILENT_MS = 20_000
/** Loads of one track before the listener gives up on it and waits for the next. */
const SILENT_RELOADS = 3
const WATCH_MS = 2000
const FRIEND_PEER_PREFIX = 'f:'

type EndReason = 'left' | 'picked' | 'ended' | 'lost' | TogetherError

/** Everything one session holds; dropped as a whole when it ends. */
interface Run {
  transport: Transport | null
  friendTransport: Transport | null
  friendGen: number
  attachFriends: ((factory: FriendTransport) => Promise<boolean>) | null
  detachFriends: (() => void) | null
  timers: Set<ReturnType<typeof setTimeout>>
  cleanups: (() => void)[]
  limits: RateLimit
  bye: () => void
}
let run: Run | null = null

const newRun = (): Run => ({
  transport: null,
  friendTransport: null,
  friendGen: 0,
  attachFriends: null,
  detachFriends: null,
  timers: new Set(),
  cleanups: [],
  limits: new RateLimit(20),
  bye: () => {},
})

function later(r: Run, fn: () => void, ms: number) {
  const id = setTimeout(() => {
    r.timers.delete(id)
    if (run === r) fn()
  }, ms)
  r.timers.add(id)
  return id
}

function every(r: Run, fn: () => void, ms: number) {
  const id = setInterval(() => run === r && fn(), ms)
  r.cleanups.push(() => clearInterval(id))
}

function teardown() {
  const r = run
  if (!r) return
  run = null
  for (const t of r.timers) clearTimeout(t)
  for (const f of r.cleanups) f()
  r.friendTransport?.leave()
  r.transport?.leave()
  setPlayerGuard(null)
}

function end(reason: EndReason) {
  if (!run) return
  const { role, code } = useTogether.getState()
  if (reason === 'left' || reason === 'picked' || reason === 'friends') run.bye()
  teardown()
  const error = reason in TOGETHER_ERRORS ? (reason as TogetherError) : null
  useTogether.setState({ ...IDLE, error })
  journal('together', `session ended: ${reason}`)
  if (error) toast(TOGETHER_ERRORS[error], 'error')
  else if (reason === 'ended') toast('Ведущий завершил совместное прослушивание', 'info')
  else if (reason === 'lost') toast('Связь с ведущим потеряна — совместное прослушивание закончилось', 'error')
  else if (reason === 'picked' && role === 'listener' && code) toast('Вы вышли из совместного прослушивания', 'info', { label: 'Вернуться', run: () => void joinSession(code) })
}

/** Leave or finish the session on purpose (button, app closing). */
export function leaveSession() {
  end('left')
}

export const clearTogetherError = () => useTogether.setState({ error: null })

/** Attaches VK friends-without-code access onto an active unified host room. */
export async function attachFriendsAccess(factory: FriendTransport): Promise<boolean> {
  if (!run?.attachFriends) return false
  return run.attachFriends(factory)
}

/** Detaches VK friends-without-code access from an active unified host room without closing the code room. */
export function detachFriendsAccess(): void {
  run?.detachFriends?.()
}

function firstWord(name?: string | null): string | null {
  const trimmed = name?.trim().split(/\s+/)[0]
  return trimmed || null
}

function myName(): string {
  return (
    firstWord(useSession.getState().user?.name) ||
    firstWord(useScSession.getState().user?.name) ||
    firstWord(useSpotifySession.getState().user?.name) ||
    'Слушатель'
  )
}

function extractSpotifyTrackId(t: Pick<Track, 'spotifyId' | 'url'>): string | undefined {
  if (t.spotifyId && /^[A-Za-z0-9]{22}$/.test(t.spotifyId)) return t.spotifyId
  if (t.url?.startsWith('spotify:track:')) {
    const id = t.url.slice('spotify:track:'.length)
    if (/^[A-Za-z0-9]{22}$/.test(id)) return id
  }
  return undefined
}

export function toWire(t: Track): WireTrack {
  // Offline local files exist only on the host's disk: display-only, never resolvable.
  if (isLocalTrack(t)) {
    return {
      owner: 0,
      id: 0,
      title: t.title.slice(0, 200),
      artist: t.artist.slice(0, 200),
      duration: Math.min(Math.max(0, t.duration), 36_000),
    }
  }
  const svc = serviceOf(t)
  if (svc === 'vk') {
    return {
      owner: t.ownerId,
      id: t.id,
      ...(t.accessKey && /^[0-9A-Za-z_-]{1,64}$/.test(t.accessKey) ? { accessKey: t.accessKey } : {}),
      title: t.title.slice(0, 200),
      artist: t.artist.slice(0, 200),
      duration: Math.min(Math.max(0, t.duration), 36_000),
    }
  }
  if (svc === 'sc') {
    return {
      owner: 0,
      id: t.id,
      service: 'sc',
      title: t.title.slice(0, 200),
      artist: t.artist.slice(0, 200),
      duration: Math.min(Math.max(0, t.duration), 36_000),
    }
  }
  if (svc === 'youtube') {
    const ytId = extractVideoId(t)
    return {
      owner: 0,
      id: t.id,
      service: 'youtube',
      ...(ytId && /^[A-Za-z0-9_-]{11}$/.test(ytId) ? { externalId: ytId } : {}),
      title: t.title.slice(0, 200),
      artist: t.artist.slice(0, 200),
      duration: Math.min(Math.max(0, t.duration), 36_000),
    }
  }
  const spId = extractSpotifyTrackId(t)
  return {
    owner: 0,
    id: t.id,
    service: 'spotify',
    ...(spId ? { externalId: spId } : {}),
    title: t.title.slice(0, 200),
    artist: t.artist.slice(0, 200),
    duration: Math.min(Math.max(0, t.duration), 36_000),
  }
}

function spotifyLiveToWire(t: SpotifyTrack): WireTrack {
  return {
    owner: 0,
    id: 0,
    service: 'spotify',
    ...(t.trackId && /^[A-Za-z0-9]{22}$/.test(t.trackId) ? { externalId: t.trackId } : {}),
    title: t.title.slice(0, 200),
    artist: t.artist.slice(0, 200),
    duration: Math.min(Math.max(0, t.duration), 36_000),
  }
}

function stripPrivateVkKey(w: WireTrack | null): WireTrack | null {
  if (!w || !w.accessKey) return w
  const copy = { ...w }
  delete copy.accessKey
  return copy
}

export type ResolveResult =
  | { ok: true; track: Track }
  | { ok: false; reason: 'needs-auth' | 'unavailable'; service: WireService | null }

/** Resolves the host's track strictly on the same platform (VK, SoundCloud, YouTube, or Spotify). */
export async function resolveWireTrack(w: WireTrack): Promise<ResolveResult> {
  if (!isResolvable(w)) return { ok: false, reason: 'unavailable', service: w.service ?? null }
  const svc: WireService = w.service ?? 'vk'

  if (svc === 'vk') {
    if (useSession.getState().phase !== 'ready') {
      return { ok: false, reason: 'needs-auth', service: 'vk' }
    }
    const [t] = await vk.getByIds([{ ownerId: w.owner, id: w.id, accessKey: w.accessKey }])
    if (t?.playable && t.url) return { ok: true, track: t }
    const page = await vk.searchTracks(`${w.artist} ${w.title}`, 0, 20)
    const found = page.items.find((c) => c.playable && sameSongAs(c, w))
    return found ? { ok: true, track: found } : { ok: false, reason: 'unavailable', service: 'vk' }
  }

  if (svc === 'sc') {
    if (useScSession.getState().phase === 'signed-out') {
      return { ok: false, reason: 'needs-auth', service: 'sc' }
    }
    try {
      const [t] = await sc.getTracks([w.id])
      if (t?.playable) return { ok: true, track: t }
      const page = await sc.search(`${w.artist} ${w.title}`)
      const found = page.tracks.find((c) => c.playable && sameSongAs(c, w))
      return found ? { ok: true, track: found } : { ok: false, reason: 'unavailable', service: 'sc' }
    } catch (e) {
      if (ScApiError.from(e).kind === 'signedOut') {
        return { ok: false, reason: 'needs-auth', service: 'sc' }
      }
      throw e
    }
  }

  if (svc === 'youtube') {
    if (!w.externalId) return { ok: false, reason: 'unavailable', service: 'youtube' }
    const stub = ytVideoToTrack({
      id: w.externalId,
      title: w.title,
      channelName: w.artist || 'YouTube',
      durationSec: w.duration,
      thumbnail: `https://i.ytimg.com/vi/${w.externalId}/hqdefault.jpg`,
      isLive: false,
    })
    try {
      const resolved = await resolveYouTubeStream(stub)
      const streamUrl = resolved.audioUrl || resolved.hlsUrl || ''
      if (!streamUrl) return { ok: false, reason: 'unavailable', service: 'youtube' }
      return {
        ok: true,
        track: {
          ...stub,
          url: streamUrl,
          duration: resolved.durationSec > 0 ? resolved.durationSec : stub.duration,
          isLive: resolved.isLive || stub.isLive,
          urlFetchedAt: resolved.fetchedAt,
        },
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (/проверку «что вы не бот»|требует вход|войдите через «alcyrel мост»/i.test(msg)) {
        return { ok: false, reason: 'needs-auth', service: 'youtube' }
      }
      if (/network|timeout|offline|dns|failed to fetch|соединен/i.test(msg)) throw e
      return { ok: false, reason: 'unavailable', service: 'youtube' }
    }
  }

  // Spotify
  const spSession = useSpotifySession.getState()
  if (spSession.phase !== 'signed-in' || spSession.regionBlocked) {
    return { ok: false, reason: 'needs-auth', service: 'spotify' }
  }
  if (!w.externalId) return { ok: false, reason: 'unavailable', service: 'spotify' }
  const res = await sp.search(`https://open.spotify.com/track/${w.externalId}`)
  const found = res.tracks.find((c) => c.playable)
  return found ? { ok: true, track: found } : { ok: false, reason: 'unavailable', service: 'spotify' }
}

/** Backwards-compatible helper returning the resolved Track or null. */
export async function resolveTrack(w: WireTrack): Promise<Track | null> {
  const res = await resolveWireTrack(w)
  return res.ok ? res.track : null
}

// ── Host ────────────────────────────────────────────────────────────────────────────────────

export type FriendTransport = (
  events: TransportEvents,
  active: () => boolean,
  isFull?: () => boolean,
) => Promise<Transport>

interface HostPlayback {
  track: WireTrack | null
  position: number
  playing: boolean
  isLocal: boolean
  key: string | null
}

const MAX_POSITION_SEC = 36_000

function readHostPlayback(hideLocal: boolean): HostPlayback {
  const spLive = useSpotify.getState()
  if (spLive.owner) {
    if (!spLive.track) {
      return { track: null, position: 0, playing: false, isLocal: false, key: null }
    }
    const wire = spotifyLiveToWire(spLive.track)
    return {
      track: wire,
      position: Math.min(MAX_POSITION_SEC, Math.max(0, spotifyPosition(spLive))),
      playing: spLive.playing,
      isLocal: false,
      key: wireKey(wire),
    }
  }
  const p = usePlayer.getState()
  if (!p.current) {
    return { track: null, position: 0, playing: false, isLocal: false, key: null }
  }
  const local = isLocalTrack(p.current)
  if (local && hideLocal) {
    return { track: null, position: 0, playing: false, isLocal: true, key: p.current.key }
  }
  const wire = toWire(p.current)
  return {
    track: wire,
    position: Math.min(MAX_POSITION_SEC, Math.max(0, livePosition())),
    playing: p.isPlaying,
    isLocal: local,
    key: p.current.key,
  }
}

export async function startHosting(friends?: FriendTransport) {
  if (run) return
  const r = (run = newRun())
  const code = friends ? null : generateCode()
  useTogether.setState({
    ...IDLE,
    phase: 'connecting',
    role: 'host',
    code,
    friendsOnly: !!friends,
    friendsAccess: !!friends,
    error: null,
  })

  const peers = new Map<string, Listener>()
  const publish = () => useTogether.setState({ listeners: [...peers.values()] })
  let seq = 0
  let last = { playing: false, position: 0, at: 0, key: null as string | null }

  const sendDirect = (msg: Message, to: string) => {
    if (to.startsWith(FRIEND_PEER_PREFIX)) {
      r.friendTransport?.send(msg, to.slice(FRIEND_PEER_PREFIX.length))
    } else {
      r.transport?.send(msg, to)
    }
  }

  const kickPeer = (peer: string) => {
    if (peer.startsWith(FRIEND_PEER_PREFIX)) {
      r.friendTransport?.kick(peer.slice(FRIEND_PEER_PREFIX.length))
    } else {
      r.transport?.kick(peer)
    }
  }

  const broadcast = (to?: string) => {
    const cur = readHostPlayback(true)
    const now = Date.now()
    const baseTrack = cur.track
    const fullTrack = friends ? stripPrivateVkKey(baseTrack) : baseTrack
    const fullMsg: Message = {
      v: 1,
      type: 'state',
      seq: ++seq,
      track: fullTrack,
      position: fullTrack ? cur.position : 0,
      playing: !!fullTrack && cur.playing,
      at: now,
    }
    last = { playing: fullMsg.playing, position: fullMsg.position, at: now, key: cur.key }

    if (to) {
      if (to.startsWith(FRIEND_PEER_PREFIX)) {
        const friendTrack = stripPrivateVkKey(baseTrack)
        sendDirect({ ...fullMsg, track: friendTrack, playing: !!friendTrack && cur.playing }, to)
      } else {
        sendDirect(fullMsg, to)
      }
      return
    }

    r.transport?.send(fullMsg)
    if (r.friendTransport) {
      const friendTrack = stripPrivateVkKey(baseTrack)
      r.friendTransport.send({ ...fullMsg, track: friendTrack, playing: !!friendTrack && cur.playing })
    }
  }

  r.bye = () => {
    r.transport?.send({ v: 1, type: 'bye' })
    r.friendTransport?.send({ v: 1, type: 'bye' })
  }

  const makeHostEvents = (prefix: string, onFatalError?: () => void): TransportEvents => ({
    admit: (rawPeer, theirs) =>
      run === r ? admit('host', theirs, { listeners: peers.size, host: null }, `${prefix}${rawPeer}`) : 'reject',
    onPeerJoin: (rawPeer) => {
      const peer = `${prefix}${rawPeer}`
      if (run !== r) return
      peers.set(peer, { peer, name: 'Слушатель', state: 'connecting' })
      publish()
      journal('together', `listener joined (${peers.size})`)
    },
    onPeerLeave: (rawPeer) => {
      const peer = `${prefix}${rawPeer}`
      if (run !== r || !peers.delete(peer)) return
      r.limits.forget(peer)
      publish()
      journal('together', `listener left (${peers.size})`)
    },
    onMessage: (raw, rawPeer) => {
      const peer = `${prefix}${rawPeer}`
      const who = peers.get(peer)
      if (!who || run !== r) return
      if (!r.limits.hit(peer, Date.now())) return void kickPeer(peer)
      const msg = parseMessage(raw)
      if (!msg) return
      if (msg.type === 'hello') {
        who.name = msg.name
        publish()
        sendDirect({ v: 1, type: 'welcome', host: myName(), listeners: peers.size }, peer)
        broadcast(peer)
      } else if (msg.type === 'status') {
        who.state = msg.state
        publish()
      } else if (msg.type === 'ping') {
        sendDirect({ v: 1, type: 'pong', t0: msg.t0, t1: Date.now() }, peer)
      } else if (msg.type === 'bye') {
        peers.delete(peer)
        r.limits.forget(peer)
        publish()
      }
    },
    onError: () => {
      if (run === r) onFatalError?.()
    },
  })

  if (!friends) {
    r.detachFriends = () => {
      if (run !== r) return
      r.friendGen++
      const ft = r.friendTransport
      r.friendTransport = null
      if (ft) {
        ft.send({ v: 1, type: 'bye' })
        ft.leave()
      }
      let removed = false
      for (const peer of [...peers.keys()]) {
        if (peer.startsWith(FRIEND_PEER_PREFIX)) {
          peers.delete(peer)
          r.limits.forget(peer)
          removed = true
        }
      }
      if (removed) publish()
      useTogether.setState({ friendsAccess: false })
    }

    r.attachFriends = async (factory: FriendTransport) => {
      if (run !== r) return false
      if (r.friendTransport) return true
      const gen = ++r.friendGen
      try {
        const ft = await factory(
          makeHostEvents(FRIEND_PEER_PREFIX, () => {
            if (run === r && r.friendGen === gen) {
              r.detachFriends?.()
              toast(TOGETHER_ERRORS.friends, 'error')
            }
          }),
          () => run === r && r.friendGen === gen,
          () => peers.size >= MAX_LISTENERS,
        )
        if (run !== r || r.friendGen !== gen) {
          ft.leave()
          return false
        }
        r.friendTransport = ft
        useTogether.setState({ friendsAccess: true })
        return true
      } catch (e) {
        if (run === r && r.friendGen === gen) {
          journal('together', `could not enable friend access: ${String(e)}`)
          useTogether.setState({ friendsAccess: false })
          toast(TOGETHER_ERRORS.friends, 'error')
        }
        return false
      }
    }
  }

  let transport: Transport
  try {
    const roomId = code ? await roomIdFor(code) : ''
    if (run !== r) return
    const events = makeHostEvents('', friends ? () => end('friends') : undefined)
    transport = friends
      ? await friends(events, () => run === r, () => peers.size >= MAX_LISTENERS)
      : await openTransport({ roomId, password: code!, role: 'host' }, events)
  } catch (e) {
    if (run !== r) return
    journal('together', `could not start hosting: ${String(e)}`)
    return end(friends ? 'friends' : 'relays')
  }
  if (run !== r) return transport.leave()
  r.transport = transport
  useTogether.setState({ phase: 'live' })
  journal('together', 'hosting started')

  // Local downloaded audio files exist only on this PC: warn once per local track.
  let warned: string | null = null
  const warnLocal = (t: Track | null) => {
    if (!t || !isLocalTrack(t) || warned === t.key) return
    warned = t.key
    toast('Локальный файл с диска слушатели не услышат — включите трек из VK, SoundCloud, Spotify или YouTube', 'info')
  }
  warnLocal(usePlayer.getState().current)

  r.cleanups.push(
    usePlayer.subscribe((p, prev) => {
      if (useSpotify.getState().owner) return
      if ((p.current?.key ?? null) !== (prev.current?.key ?? null)) warnLocal(p.current)
      if ((p.current?.key ?? null) !== (prev.current?.key ?? null) || p.isPlaying !== prev.isPlaying) return broadcast()
      if (p.position === prev.position) return
      const expected = last.position + (last.playing ? (Date.now() - last.at) / 1000 : 0)
      if (Math.abs(p.position - expected) > SEEK_JUMP) broadcast()
    }),
    useSpotify.subscribe((spState, prev) => {
      if (!spState.owner && !prev.owner) return
      const curId = spState.track ? `${spState.track.trackId ?? ''}:${spState.track.title}` : null
      const prevId = prev.track ? `${prev.track.trackId ?? ''}:${prev.track.title}` : null
      if (spState.owner !== prev.owner || curId !== prevId || spState.playing !== prev.playing) {
        return broadcast()
      }
      if (!spState.owner || !spState.track) return
      const pos = spotifyPosition(spState)
      const expected = last.position + (last.playing ? (Date.now() - last.at) / 1000 : 0)
      if (Math.abs(pos - expected) > SEEK_JUMP) broadcast()
    }),
  )

  every(r, () => broadcast(), HEARTBEAT_MS)
  const checkRelays = async () => {
    const up = await transport.relaysUp()
    if (run !== r) return
    useTogether.setState({ offline: !up })
  }
  later(r, () => void checkRelays(), 8000)
  every(r, () => void checkRelays(), RELAY_CHECK_MS)
}

// ── Listener ────────────────────────────────────────────────────────────────────────────────

export async function joinSession(input: string | FriendTransport) {
  if (run) return
  const friends = typeof input === 'function' ? input : null
  const code = typeof input === 'string' ? normalizeCode(input) : null
  if (!friends && !code) return void useTogether.setState({ error: 'code' })
  const r = (run = newRun())
  useTogether.setState({
    ...IDLE,
    phase: 'connecting',
    role: 'listener',
    code,
    friendsOnly: !!friends,
    error: null,
  })

  let hostPeer: string | null = null
  let lastSeq = -1
  let host: HostState | null = null
  let followingKey: string | null = null
  let unavailableKey: string | null = null
  let resolvingKey: string | null = null
  let resolveSeq = 0
  let localPaused = false
  let applying = false
  let lastStatus: ListenerState | null = null
  let lostTimer: ReturnType<typeof setTimeout> | null = null
  let lastHint = 0
  const promptedAuthServices = new Set<WireService>()
  const samples: ClockSample[] = []
  const pendingPings = new Set<number>()
  let offset = 0
  // what the listener has really heard: the position moved by playing, not by our own seeks
  let heardAt = Date.now()
  let lastPosition = 0
  let seekedBy = 0
  let reloads = { key: '', count: 0 }

  const send = (msg: Message) => {
    if (hostPeer) r.transport?.send(msg, hostPeer)
  }
  const status = (s: ListenerState) => {
    if (s === lastStatus) return
    lastStatus = s
    send({ v: 1, type: 'status', state: s })
  }
  const asSync = (fn: () => void) => {
    applying = true
    try {
      fn()
    } finally {
      applying = false
    }
  }
  r.bye = () => send({ v: 1, type: 'bye' })

  const stopSpotifyIfOwner = (keepForSpotifyPlay = false) => {
    if (!useSpotify.getState().owner) return
    releaseSpotifyPlayback()
    if (!keepForSpotifyPlay) void spotifyControl('pause').catch(() => {})
  }

  const clearUnavailable = () => {
    unavailableKey = null
    if (useTogether.getState().unavailable) {
      useTogether.setState({ unavailable: false, unavailableReason: null, unavailableService: null })
    }
  }

  const apply = () => {
    if (run !== r || !host) return
    if (!host.track) {
      clearUnavailable()
      stopSpotifyIfOwner(false)
    } else if (wireKey(host.track) === unavailableKey) {
      stopSpotifyIfOwner(false)
      if (usePlayer.getState().isPlaying) asSync(() => usePlayer.getState().pause())
      return
    } else if (unavailableKey !== null) {
      clearUnavailable()
    }
    const p = usePlayer.getState()
    const local = {
      followingKey,
      position: livePosition(),
      playing: p.isPlaying,
      loading: p.isLoading || resolvingKey !== null,
      localPaused,
    }
    for (const a of decide(host, local, Date.now(), offset)) act(a)
  }

  const act = (a: FollowAction) => {
    if (a.kind === 'load') return void load(a.track)
    asSync(() => {
      const p = usePlayer.getState()
      if (a.kind === 'seek') seekedBy += a.to - livePosition()
      if (a.kind === 'seek') p.seek(a.to)
      else if (a.kind === 'play') p.play()
      else p.pause()
    })
  }

  const load = async (w: WireTrack) => {
    const key = wireKey(w)
    if (resolvingKey === key) return
    resolvingKey = key
    const seq = ++resolveSeq
    let result: ResolveResult | null = null
    let offline = false
    try {
      result = await resolveWireTrack(w)
    } catch {
      offline = true
    }
    if (run !== r || seq !== resolveSeq) return
    resolvingKey = null
    // The host moved on while we were looking: follow the newer word instead
    if (!host?.track || wireKey(host.track) !== key) return apply()
    // Platform API did not answer (no internet for a moment): the host's next word tries again
    if (offline) {
      followingKey = null
      return
    }
    if (!result || !result.ok) {
      const reason = result && !result.ok ? result.reason : 'unavailable'
      const svc = result && !result.ok ? result.service : (w.service ?? null)
      unavailableKey = key
      followingKey = null
      useTogether.setState({ unavailable: true, unavailableReason: reason, unavailableService: svc })
      status('unavailable')
      stopSpotifyIfOwner(false)
      if (usePlayer.getState().isPlaying) asSync(() => usePlayer.getState().pause())
      if (reason === 'needs-auth' && svc && !promptedAuthServices.has(svc)) {
        promptedAuthServices.add(svc)
        toast(`Ведущий слушает ${SERVICE_LABELS[svc]} — подключите площадку, чтобы слышать трек`, 'info', {
          label: 'Подключить',
          run: () => useRouter.getState().push({ name: 'settings' }),
        })
      }
      return
    }
    clearUnavailable()
    followingKey = key
    const play = host.playing && !localPaused
    stopSpotifyIfOwner(serviceOf(result.track) === 'spotify' && play)
    const label = `Вместе с ${useTogether.getState().hostName ?? 'ведущим'}`
    const at = expectedPosition(host, Date.now(), offset)
    asSync(() => usePlayer.getState().playList([result!.track], 0, { startAt: at, paused: !play, source: { kind: 'list', label } }))
    status(localPaused ? 'paused' : 'listening')
  }

  const guard = (intent: PlayerIntent): boolean => {
    if (applying || run !== r) return true
    switch (intent) {
      case 'pause':
        localPaused = true
        status('paused')
        return true
      case 'resume':
        localPaused = false
        status(unavailableKey ? 'unavailable' : 'listening')
        queueMicrotask(apply)
        return false
      case 'pick':
        queueMicrotask(() => { if (run === r) end('picked') })
        return true
      default:
        if (Date.now() - lastHint > 4000) {
          lastHint = Date.now()
          toast(`Треками и перемоткой управляет ${useTogether.getState().hostName ?? 'ведущий'}`, 'info')
        }
        return false
    }
  }

  const ping = () => {
    const t0 = Date.now()
    pendingPings.add(t0)
    if (pendingPings.size > 20) pendingPings.delete(pendingPings.values().next().value!)
    send({ v: 1, type: 'ping', t0 })
  }

  /** The sound should be coming and is not (a CDN node that never answers, a player stuck after an error): load the track again. */
  const watchSound = () => {
    const p = usePlayer.getState()
    const position = livePosition()
    const played = position - lastPosition - seekedBy
    lastPosition = position
    seekedBy = 0
    const online = typeof navigator === 'undefined' || navigator.onLine !== false
    const expected = online && useTogether.getState().phase === 'live' && !!host?.playing && !!host.track && followingKey === wireKey(host.track) && !localPaused && resolvingKey === null
    if (!expected || (p.isPlaying && played > 0.5)) return void (heardAt = Date.now())
    if (Date.now() - heardAt < SILENT_MS) return
    heardAt = Date.now()
    const key = followingKey!
    if (reloads.key !== key) reloads = { key, count: 0 }
    reloads.count++
    journal('together', `no sound for ${SILENT_MS / 1000} s (playing ${p.isPlaying}, loading ${p.isLoading}, at ${Math.round(position)} s), ${reloads.count > SILENT_RELOADS ? 'giving up on the track' : 'loading it again'}`)
    if (reloads.count > SILENT_RELOADS) {
      unavailableKey = key
      followingKey = null
      useTogether.setState({ unavailable: true, unavailableReason: 'unavailable', unavailableService: host?.track?.service ?? 'vk' })
      status('unavailable')
      if (p.isPlaying) asSync(() => usePlayer.getState().pause())
      toast('Звук этого трека не загружается — включится следующий', 'error')
      return
    }
    followingKey = null
    apply()
  }

  let transport: Transport
  try {
    const roomId = code ? await roomIdFor(code) : ''
    if (run !== r) return
    const events: TransportEvents = {
      admit: (peer, theirs) => run === r ? admit('listener', theirs, { listeners: 0, host: hostPeer }, peer) : 'reject',
      onPeerJoin: (peer) => {
        if (run !== r) return
        // Only a host gets through our handshake
        hostPeer = peer
        if (lostTimer) clearTimeout(lostTimer)
        lostTimer = null
        later(
          r,
          () => {
            useTogether.setState({ phase: 'live' })
            lastStatus = null
            send({ v: 1, type: 'hello', name: myName() })
            status(unavailableKey ? 'unavailable' : localPaused ? 'paused' : 'listening')
            for (let i = 0; i < 5; i++) later(r, ping, 300 * i)
            setPlayerGuard(guard)
            journal('together', 'joined a session')
          },
          0,
        )
      },
      onPeerLeave: (peer) => {
        if (peer !== hostPeer || run !== r) return
        useTogether.setState({ phase: 'reconnecting' })
        lostTimer = later(r, () => end('lost'), LOST_MS)
      },
      onMessage: (raw, peer) => {
        if (peer !== hostPeer || run !== r || !r.limits.hit(peer, Date.now())) return
        const msg = parseMessage(raw)
        if (!msg) return
        if (msg.type === 'welcome') {
          useTogether.setState({ hostName: msg.host })
        } else if (msg.type === 'state') {
          if (msg.seq <= lastSeq) return
          lastSeq = msg.seq
          host = { seq: msg.seq, track: msg.track, position: msg.position, playing: msg.playing, at: msg.at }
          apply()
        } else if (msg.type === 'pong') {
          if (!pendingPings.delete(msg.t0)) return
          samples.push({ t0: msg.t0, t1: msg.t1, t2: Date.now() })
          if (samples.length > 10) samples.shift()
          offset = bestOffset(samples)
        } else if (msg.type === 'bye') {
          end('ended')
        }
      },
      onError: (e) => {
        if (run !== r) return
        if (e === 'full') end('full')
        else if (friends) end('friends')
      },
    }
    transport = friends
      ? await friends(events, () => run === r)
      : await openTransport({ roomId, password: code!, role: 'listener' }, events)
  } catch (e) {
    if (run !== r) return
    journal('together', `could not join: ${String(e)}`)
    return end(friends ? 'friends' : 'relays')
  }
  if (run !== r) return transport.leave()
  r.transport = transport

  const retryOnAuth = (svc: WireService) => {
    const st = useTogether.getState()
    if (run !== r || st.unavailableReason !== 'needs-auth' || st.unavailableService !== svc) return
    unavailableKey = null
    useTogether.setState({ unavailable: false, unavailableReason: null, unavailableService: null })
    apply()
  }

  every(r, ping, CLOCK_EVERY_MS)
  every(r, watchSound, WATCH_MS)
  r.cleanups.push(
    // Once the sound really starts, check once more: loading took a moment, the host did not wait
    usePlayer.subscribe((p, prev) => {
      if (prev.isLoading && !p.isLoading && p.isPlaying) later(r, apply, SETTLE_MS)
    }),
    useSession.subscribe((st, prev) => {
      if (st.phase === 'ready' && prev.phase !== 'ready') retryOnAuth('vk')
    }),
    useScSession.subscribe((st, prev) => {
      if (st.phase === 'signed-in' && prev.phase !== 'signed-in') retryOnAuth('sc')
    }),
    useSpotifySession.subscribe((st, prev) => {
      const ready = st.phase === 'signed-in' && !st.regionBlocked
      const wasReady = prev.phase === 'signed-in' && !prev.regionBlocked
      if (ready && !wasReady) retryOnAuth('spotify')
    }),
    useYtSession.subscribe((st, prev) => {
      if (st.phase === 'signed-in' && prev.phase !== 'signed-in') retryOnAuth('youtube')
    }),
  )
  later(
    r,
    async () => {
      if (hostPeer || run !== r) return
      const up = await transport.relaysUp()
      if (run !== r || hostPeer) return
      const error: TogetherError = !up ? 'relays' : friends ? 'closed' : 'nobody'
      end(error)
    },
    NOBODY_MS,
  )
}

if (typeof window !== 'undefined') window.addEventListener('pagehide', () => leaveSession())
