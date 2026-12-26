import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Track } from '../vk/models'
import type { OpenTransport, TransportEvents } from './transport'

const h = vi.hoisted(() => ({
  calls: [] as string[],
  toasts: [] as { text: string; action?: { label: string } }[],
  guard: null as ((intent: string) => boolean) | null,
  offline: false,
  searched: 0,
  vkPhase: 'ready' as 'ready' | 'none' | 'pending',
  scPhase: 'signed-in' as 'signed-in' | 'signed-out' | 'checking',
  spotifyPhase: 'signed-in' as 'signed-in' | 'signed-out' | 'checking',
  spotifyRegionBlocked: false,
  spotifyOwner: false,
  spotifyPlaying: false,
  spotifyTrack: null as null | { trackId?: string; title: string; artist: string; album: string; position: number; duration: number; liked: null; shuffle: boolean; repeat: 'off'; volume: number },
  ytFailAuth: false,
}))

vi.mock('../player/store', async () => {
  const { create } = await import('zustand')
  const allow = (intent: string) => !h.guard || h.guard(intent)
  interface P {
    current: Track | null
    isPlaying: boolean
    isLoading: boolean
    position: number
    playList(tracks: Track[], i: number, opts?: { startAt?: number; paused?: boolean }): void
    play(): void
    pause(): void
    seek(s: number): void
    next(manual?: boolean): void
  }
  const usePlayer = create<P>((set) => ({
    current: null,
    isPlaying: false,
    isLoading: false,
    position: 0,
    playList(tracks, _i, opts) {
      if (!allow('pick')) return
      h.calls.push(`playList ${tracks[0].key} at=${Math.round(opts?.startAt ?? 0)} ${opts?.paused ? 'paused' : 'playing'}`)
      set({ current: tracks[0], isPlaying: !opts?.paused, position: opts?.startAt ?? 0 })
    },
    play() {
      if (!allow('resume')) return
      h.calls.push('play')
      set({ isPlaying: true })
    },
    pause() {
      if (!allow('pause')) return
      h.calls.push('pause')
      set({ isPlaying: false })
    },
    seek(s) {
      if (!allow('seek')) return
      h.calls.push(`seek ${Math.round(s)}`)
      set({ position: s })
    },
    next() {
      if (!allow('skip')) return
      h.calls.push('next')
    },
  }))
  return {
    usePlayer,
    setPlayerGuard: (g: typeof h.guard) => void (h.guard = g),
    livePosition: () => usePlayer.getState().position,
  }
})
vi.mock('../app/session', async () => {
  const { create } = await import('zustand')
  const useSession = create(() => ({ phase: 'ready' as 'ready' | 'none' | 'pending', user: { id: 1, name: 'Дима Иванов' } }))
  return { useSession }
})
vi.mock('../sc/session', async () => {
  const { create } = await import('zustand')
  const useScSession = create(() => ({ phase: 'signed-in' as 'signed-in' | 'signed-out' | 'checking', user: { id: 7, name: 'ScUser' } }))
  return { useScSession }
})
vi.mock('../spotify/session', async () => {
  const { create } = await import('zustand')
  const useSpotifySession = create(() => ({ phase: 'signed-in' as 'signed-in' | 'signed-out' | 'checking', regionBlocked: false, user: { id: 'sp1', name: 'SpUser' } }))
  return { useSpotifySession }
})
vi.mock('../youtube/session', async () => {
  const { create } = await import('zustand')
  const useYtSession = create(() => ({ phase: 'signed-in' as 'signed-in' | 'signed-out' | 'checking' }))
  return { useYtSession }
})
vi.mock('../spotify/runtime', async () => {
  const { create } = await import('zustand')
  const useSpotify = create(() => ({
    status: { open: false },
    owner: false,
    playing: false,
    track: null as null | { trackId?: string; title: string; artist: string; album: string; position: number; duration: number; liked: null; shuffle: boolean; repeat: 'off'; volume: number },
    at: 0,
  }))
  return {
    useSpotify,
    spotifyPosition: (st: { track: { position: number } | null; playing: boolean; at: number } = useSpotify.getState(), now = Date.now()) => {
      if (!st.track) return 0
      return st.track.position + (st.playing ? (now - st.at) / 1000 : 0)
    },
    releaseSpotifyPlayback: () => useSpotify.setState({ owner: false, playing: false, track: null }),
    spotifyControl: async () => true,
  }
})
vi.mock('../app/router', () => ({ useRouter: { getState: () => ({ push: vi.fn() }) } }))
vi.mock('../app/toast', () => ({ toast: (text: string, _icon?: string, action?: { label: string }) => void h.toasts.push({ text, action }) }))
vi.mock('../lib/journal', () => ({ journal: () => {} }))
vi.mock('../vk/api', () => ({
  getByIds: async ([w]: { ownerId: number; id: number }[]) => {
    if (h.offline) throw new Error('offline')
    return [trackOf(w.ownerId, w.id)]
  },
  searchTracks: async () => {
    h.searched++
    return { count: 0, items: [] }
  },
}))
vi.mock('../sc/api', () => ({
  getTracks: async (ids: number[]) => {
    if (h.offline) throw new Error('offline')
    return ids.map((id) => ({
      ...trackOf(0, id),
      service: 'sc' as const,
      key: `sc_${id}`,
      title: 'SC Beat',
      artist: 'Night Owl',
      duration: 201,
    }))
  },
  search: async () => ({ tracks: [], users: [], playlists: [] }),
}))
vi.mock('../spotify/api', () => ({
  search: async (q: string) => {
    if (h.offline) throw new Error('offline')
    const m = /track\/([A-Za-z0-9]{22})/.exec(q)
    if (!m) return { tracks: [], artists: [], playlists: [], albums: [] }
    return {
      tracks: [
        {
          ...trackOf(0, 1),
          service: 'spotify' as const,
          spotifyId: m[1],
          key: `sp_${m[1]}`,
          title: 'Spotify Hit',
          artist: 'Star',
          duration: 195,
          url: `spotify:track:${m[1]}`,
        },
      ],
      artists: [],
      playlists: [],
      albums: [],
    }
  },
}))
vi.mock('../youtube/api', () => ({
  extractVideoId: (t: { youtubeId?: string; key?: string }) => t.youtubeId ?? (t.key?.startsWith('yt_') ? t.key.slice(3) : null),
  resolveYouTubeStream: async (t: { youtubeId?: string }) => {
    if (h.offline) throw new Error('network failed')
    if (h.ytFailAuth) throw new Error('Войдите через «Alcyrel Мост», чтобы смотреть это видео')
    return {
      videoId: t.youtubeId ?? 'dQw4w9WgXcQ',
      audioUrl: 'https://rr1.googlevideo.com/audio',
      videoUrl: null,
      videoQuality: null,
      videoFormats: [],
      hlsUrl: null,
      durationSec: 213,
      isLive: false,
      chapters: [],
      captionTracks: [],
      related: [],
      fetchedAt: Date.now(),
    }
  },
}))

function trackOf(owner: number, id: number): Track {
  return {
    id,
    ownerId: owner,
    key: `${owner}_${id}`,
    artist: 'Северный ветер',
    title: 'Ночной город',
    duration: 214,
    url: 'https://example/x.m3u8',
    urlFetchedAt: 1,
    explicit: false,
    artists: [],
    playable: true,
    hasLyrics: false,
    liked: false,
  }
}

const { usePlayer } = await import('../player/store')
const { useSession } = await import('../app/session')
const { useScSession } = await import('../sc/session')
const { useSpotifySession } = await import('../spotify/session')
const { useSpotify } = await import('../spotify/runtime')
const {
  attachFriendsAccess,
  detachFriendsAccess,
  joinSession,
  leaveSession,
  resolveTrack,
  setTransportFactory,
  startHosting,
  toWire,
  useTogether,
} = await import('./session')
let ev: TransportEvents
let sent: { msg: { type: string } & Record<string, unknown>; to?: string }[]
let kicked: string[]
let left: boolean
let relays: boolean

const openTestTransport: OpenTransport = async (_opts, events) => {
  ev = events
  return {
    send: (msg, to) => void sent.push({ msg: msg as never, to }),
    relaysUp: async () => relays,
    kick: (peer) => void kicked.push(peer),
    leave: () => void (left = true),
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  h.calls.length = 0
  h.toasts.length = 0
  h.offline = false
  h.ytFailAuth = false
  sent = []
  kicked = []
  left = false
  relays = true
  useSession.setState({ phase: 'ready', user: { id: 1, name: 'Дима Иванов' } })
  useScSession.setState({ phase: 'signed-in', user: { id: 7, name: 'ScUser' } })
  useSpotifySession.setState({ phase: 'signed-in', regionBlocked: false, user: { id: 'sp1', name: 'SpUser' } })
  useSpotify.setState({ status: { open: false }, owner: false, playing: false, track: null, at: 0 })
  usePlayer.setState({ current: null, isPlaying: false, isLoading: false, position: 0 })
  setTransportFactory(openTestTransport)
})

afterEach(() => {
  leaveSession()
  useTogether.setState({ error: null })
  vi.useRealTimers()
})

const sentTo = (peer: string, type: string) => sent.filter((s) => s.to === peer && s.msg.type === type).map((s) => s.msg)
const sentAll = (type: string) => sent.filter((s) => !s.to && s.msg.type === type).map((s) => s.msg)
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
  await vi.advanceTimersByTimeAsync(1)
}

describe('changing sessions', () => {
  test.each(['host', 'listener'])('a cancelled %s connection failing late cannot end the new room', async (role) => {
    const opening = new Promise<(error: Error) => void>((ready) => {
      setTransportFactory(() => new Promise<never>((_, reject) => ready(reject)))
    })
    const first = role === 'host' ? startHosting() : joinSession('K7QM-2XFD-9WRA-HT4C')
    const failFirst = await opening
    leaveSession()
    setTransportFactory(openTestTransport)
    await startHosting()
    failFirst(new Error('offline'))
    await first
    expect(useTogether.getState()).toMatchObject({ phase: 'live', role: 'host', error: null })
    expect(left).toBe(false)
    expect(h.toasts).toEqual([])
  })

  test('restarting hosting changes the invite, keeps local playback and ignores old peers', async () => {
    const playback = { current: trackOf(-2001, 1), isPlaying: true, position: 73 }
    usePlayer.setState(playback)
    await startHosting()
    const firstCode = useTogether.getState().code
    const old = ev
    old.onPeerJoin('old')
    leaveSession()
    expect(usePlayer.getState()).toMatchObject(playback)
    await startHosting()
    expect(useTogether.getState().code).not.toBe(firstCode)
    ev.onPeerJoin('new')
    old.onPeerLeave('old')
    old.onPeerJoin('late')
    expect(useTogether.getState().listeners.map((l) => l.peer)).toEqual(['new'])
    expect(old.admit('late', { role: 'listener', full: false })).toBe('reject')
    ev.onMessage({ v: 1, type: 'hello', name: 'Саша' }, 'new')
    expect(sentTo('new', 'state')[0]).toMatchObject({ track: { id: 1 }, playing: true, position: 73 })
    expect(usePlayer.getState()).toMatchObject(playback)
    expect(h.calls).toEqual([])
  })

  test('a late room-full error cannot stop hosting after cancelling a join', async () => {
    await joinSession('K7QM-2XFD-9WRA-HT4C')
    const old = ev
    leaveSession()
    await startHosting()
    old.onError('full')
    expect(useTogether.getState()).toMatchObject({ phase: 'live', role: 'host', error: null })
    expect(h.toasts).toEqual([])
  })
})

describe('hosting', () => {
  test('confirmed friends follow all 4 services without a code or private VK keys, skipping only local files', async () => {
    const track = { ...trackOf(-2001, 23), accessKey: 'secret' }
    usePlayer.setState({ current: track, isPlaying: true, position: 41 })
    await startHosting(events => openTestTransport({ roomId: '', password: '', role: 'host' }, events))
    expect(useTogether.getState()).toMatchObject({ friendsOnly: true, code: null, role: 'host', phase: 'live' })
    ev.onPeerJoin('linked')
    ev.onMessage({ v: 1, type: 'hello', name: 'Друг' }, 'linked')
    const state = sentTo('linked', 'state')[0]
    expect(state).toMatchObject({ track: { id: 23 }, playing: true, position: 41 })
    expect(state.track).not.toHaveProperty('accessKey')
    expect(track.accessKey).toBe('secret')
    usePlayer.setState({ current: { ...track, service: 'sc', id: 402, key: 'sc_402' } })
    expect(sentAll('state').at(-1)).toMatchObject({ track: { service: 'sc', id: 402 }, playing: true })
    usePlayer.setState({ current: { ...track, localPath: 'C:\\Music\\local.mp3', key: 'local_1' } })
    expect(sentAll('state').at(-1)).toMatchObject({ track: null, playing: false, position: 0 })
    ev.onError('relays')
    expect(useTogether.getState()).toMatchObject({ role: null, friendsOnly: false, error: 'friends' })
    expect(sentAll('bye')).toHaveLength(1)
    expect(left).toBe(true)
  })

  test('unified host room supports attaching and detaching VK friends access live without closing the code room', async () => {
    usePlayer.setState({ current: { ...trackOf(-2001, 23), accessKey: 'secret' }, isPlaying: true, position: 15 })
    await startHosting()
    const codeEv = ev
    codeEv.onPeerJoin('code-peer')
    codeEv.onMessage({ v: 1, type: 'hello', name: 'КодДруг' }, 'code-peer')

    let friendEv!: TransportEvents
    const friendSent: Array<{ msg: Record<string, unknown>; to?: string }> = []
    let friendLeft = false
    await attachFriendsAccess(async (events) => {
      friendEv = events
      return {
        send: (msg, to) => void friendSent.push({ msg: msg as never, to }),
        relaysUp: async () => true,
        kick: () => {},
        leave: () => void (friendLeft = true),
      }
    })
    expect(useTogether.getState().friendsAccess).toBe(true)
    friendEv.onPeerJoin('vk-topic-1')
    friendEv.onMessage({ v: 1, type: 'hello', name: 'ВКДруг' }, 'vk-topic-1')
    expect(useTogether.getState().listeners).toHaveLength(2)
    // VK friends never receive private accessKey while code listeners do.
    const friendState = friendSent.find((s) => s.msg.type === 'state')
    expect(friendState?.msg.track).not.toHaveProperty('accessKey')

    detachFriendsAccess()
    expect(friendLeft).toBe(true)
    expect(useTogether.getState().friendsAccess).toBe(false)
    expect(useTogether.getState().phase).toBe('live')
    expect(useTogether.getState().listeners.map((l) => l.name)).toEqual(['КодДруг'])
  })

  test('visiting a friend syncs using the existing player and leaves without keeping a reusable code', async () => {
    await joinSession(events => openTestTransport({ roomId: '', password: '', role: 'listener' }, events))
    ev.onPeerJoin('linked')
    await flush()
    ev.onMessage({ v: 1, type: 'welcome', host: 'Саша', listeners: 1 }, 'linked')
    ev.onMessage({ v: 1, type: 'state', seq: 1, track: toWire(trackOf(-2001, 23)), playing: true, position: 41, at: Date.now() }, 'linked')
    await flush()
    expect(useTogether.getState()).toMatchObject({ friendsOnly: true, code: null, role: 'listener', hostName: 'Саша' })
    expect(h.calls).toContain('playList -2001_23 at=41 playing')
    ev.onMessage({ v: 1, type: 'bye' }, 'linked')
    expect(useTogether.getState()).toMatchObject({ role: null, friendsOnly: false, code: null })
    expect(left).toBe(true)
  })

  test('a listener who says hello gets a welcome and the current state', async () => {
    usePlayer.setState({ current: trackOf(-2001, 5123), isPlaying: true, position: 30 })
    await startHosting()
    expect(useTogether.getState()).toMatchObject({ phase: 'live', role: 'host' })
    expect(useTogether.getState().code).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/)
    expect(ev.admit('p1', { role: 'listener', full: false })).toBe('accept')
    ev.onPeerJoin('p1')
    ev.onMessage({ v: 1, type: 'hello', name: 'Саша' }, 'p1')
    expect(sentTo('p1', 'welcome')).toEqual([{ v: 1, type: 'welcome', host: 'Дима', listeners: 1 }])
    expect(sentTo('p1', 'state')[0]).toMatchObject({ track: { owner: -2001, id: 5123, title: 'Ночной город' }, position: 30, playing: true })
    expect(useTogether.getState().listeners).toEqual([{ peer: 'p1', name: 'Саша', state: 'connecting' }])
    ev.onMessage({ v: 1, type: 'status', state: 'listening' }, 'p1')
    expect(useTogether.getState().listeners[0].state).toBe('listening')
  })

  test('the sixth listener is turned away and a flood gets its sender dropped', async () => {
    await startHosting()
    for (let i = 1; i <= 5; i++) {
      expect(ev.admit(`p${i}`, { role: 'listener', full: false })).toBe('accept')
      ev.onPeerJoin(`p${i}`)
    }
    expect(ev.admit('p6', { role: 'listener', full: false })).toBe('full')
    expect(ev.admit('h2', { role: 'host', full: false })).toBe('reject')
    for (let i = 0; i < 25; i++) ev.onMessage({ v: 1, type: 'ping', t0: i }, 'p1')
    expect(kicked).toContain('p1')
    expect(sentTo('p1', 'pong').length).toBe(20)
  })

  test('changes on the host player go out to everyone; finishing says goodbye', async () => {
    usePlayer.setState({ current: trackOf(-2001, 1), isPlaying: true, position: 10 })
    await startHosting()
    usePlayer.setState({ current: trackOf(-2001, 2), position: 0 })
    expect(sentAll('state').at(-1)).toMatchObject({ track: { id: 2 } })
    usePlayer.setState({ position: 95 })
    expect(sentAll('state').at(-1)).toMatchObject({ position: 95 })
    usePlayer.setState({ isPlaying: false })
    expect(sentAll('state').at(-1)).toMatchObject({ playing: false })
    leaveSession()
    expect(sentAll('bye').length).toBe(1)
    expect(left).toBe(true)
    expect(useTogether.getState().phase).toBe('idle')
  })
})

describe('listening', () => {
  const state = (seq: number, p: Record<string, unknown> = {}) => ({
    v: 1,
    type: 'state',
    seq,
    track: { owner: -2001, id: 5123, title: 'Ночной город', artist: 'Северный ветер', duration: 214 },
    position: 40,
    playing: true,
    at: Date.now(),
    ...p,
  })

  async function connected() {
    await joinSession('K7QM-2XFD-9WRA-HT4C')
    expect(ev.admit('h1', { role: 'host', full: false })).toBe('accept')
    ev.onPeerJoin('h1')
    await flush()
    ev.onMessage({ v: 1, type: 'welcome', host: 'Дима', listeners: 1 }, 'h1')
  }

  test('a queued exit for picking local music cannot close the next room', async () => {
    await connected()
    usePlayer.getState().playList([trackOf(1, 77)], 0)
    leaveSession()
    await startHosting()
    expect(useTogether.getState()).toMatchObject({ phase: 'live', role: 'host' })
    expect(h.toasts).toEqual([])
  })

  test('says hello, then plays the host track from the host position', async () => {
    await connected()
    expect(sentTo('h1', 'hello')).toEqual([{ v: 1, type: 'hello', name: 'Дима' }])
    ev.onMessage(state(1), 'h1')
    await flush()
    expect(h.calls).toContain('playList -2001_5123 at=40 playing')
    expect(useTogether.getState()).toMatchObject({ phase: 'live', role: 'listener', hostName: 'Дима' })
  })

  test('words from anyone but the host, and states older than the last one, are ignored', async () => {
    await connected()
    expect(ev.admit('h2', { role: 'host', full: false })).toBe('reject')
    ev.onMessage(state(5), 'x9')
    ev.onMessage(state(2), 'h1')
    await flush()
    ev.onMessage(state(1, { track: { owner: -2001, id: 999, title: 'Другой', artist: 'X', duration: 100 } }), 'h1')
    await flush()
    expect(h.calls.filter((c) => c.startsWith('playList'))).toEqual(['playList -2001_5123 at=40 playing'])
  })

  test('the listener pause stays theirs, and play catches up with the host', async () => {
    await connected()
    ev.onMessage(state(1), 'h1')
    await flush()
    usePlayer.getState().pause()
    expect(h.calls.at(-1)).toBe('pause')
    expect(sentTo('h1', 'status').at(-1)).toMatchObject({ state: 'paused' })
    vi.setSystemTime(Date.now() + 20_000)
    ev.onMessage(state(2, { position: 60, at: Date.now() - 20_000 }), 'h1')
    await flush()
    expect(h.calls.at(-1)).toBe('pause')
    usePlayer.getState().play()
    await flush()
    expect(h.calls.slice(-2)).toEqual(['seek 80', 'play'])
    expect(sentTo('h1', 'status').at(-1)).toMatchObject({ state: 'listening' })
  })

  test('seeking and skipping are refused with a hint; picking other music leaves with a way back', async () => {
    await connected()
    ev.onMessage(state(1), 'h1')
    await flush()
    usePlayer.getState().next(true)
    usePlayer.getState().seek(100)
    expect(h.calls.some((c) => c === 'next' || c === 'seek 100')).toBe(false)
    expect(h.toasts.at(-1)?.text).toContain('управляет Дима')
    usePlayer.getState().playList([trackOf(1, 77)], 0)
    await flush()
    expect(h.calls.at(-1)).toBe('playList 1_77 at=0 playing')
    expect(useTogether.getState().phase).toBe('idle')
    expect(sentTo('h1', 'bye').length).toBe(1)
    expect(h.toasts.at(-1)).toMatchObject({ text: 'Вы вышли из совместного прослушивания', action: { label: 'Вернуться' } })
  })

  /** The host plays on for `seconds`, saying where it is every 5 s; `heard` moves the listener's player like real sound would. */
  let hostSeq = 100
  async function hostPlaysOn(seconds: number, heard: boolean) {
    const start = Date.now()
    for (let t = 1; t <= seconds; t++) {
      await vi.advanceTimersByTimeAsync(1000)
      if (heard && usePlayer.getState().isPlaying) usePlayer.setState({ position: usePlayer.getState().position + 1 })
      if (t % 5 === 0) ev.onMessage(state(++hostSeq, { position: 40 + (Date.now() - start) / 1000, at: Date.now() }), 'h1')
    }
    await flush()
  }
  const loads = () => h.calls.filter((c) => c.startsWith('playList')).length

  test('no sound while the host plays: the track loads again, three times at most, then waits for the next one', async () => {
    await connected()
    ev.onMessage(state(1), 'h1')
    await flush()
    expect(loads()).toBe(1)
    // the follow seeks move the timeline, but nothing is heard
    await hostPlaysOn(25, false)
    expect(loads()).toBe(2)
    await hostPlaysOn(75, false)
    expect(loads()).toBe(4)
    expect(useTogether.getState().unavailable).toBe(true)
    expect(sentTo('h1', 'status').at(-1)).toMatchObject({ state: 'unavailable' })
    expect(h.toasts.at(-1)?.text).toMatch(/не загружается/)
    // the host's next track is tried afresh
    ev.onMessage(state(++hostSeq, { track: { owner: -2001, id: 777, title: 'Другой', artist: 'X', duration: 100 }, at: Date.now() }), 'h1')
    await flush()
    expect(loads()).toBe(5)
  })

  test('a reload that meets no internet is tried again later, not taken for an unavailable track', async () => {
    await connected()
    ev.onMessage(state(1), 'h1')
    await flush()
    h.offline = true
    await hostPlaysOn(25, false)
    expect(useTogether.getState().unavailable).toBe(false)
    h.offline = false
    await hostPlaysOn(6, false)
    expect(loads()).toBe(2)
  })

  test('a listener whose sound plays is left alone', async () => {
    await connected()
    ev.onMessage(state(1), 'h1')
    await flush()
    await hostPlaysOn(60, true)
    expect(loads()).toBe(1)
  })

  test('goodbye from the host ends the session; music keeps playing', async () => {
    await connected()
    ev.onMessage(state(1), 'h1')
    await flush()
    ev.onMessage({ v: 1, type: 'bye' }, 'h1')
    expect(useTogether.getState().phase).toBe('idle')
    expect(usePlayer.getState().isPlaying).toBe(true)
    expect(h.toasts.at(-1)?.text).toBe('Ведущий завершил совместное прослушивание')
  })

  test('20 seconds without a host: a clear reason instead of silence', async () => {
    await joinSession('K7QM-2XFD-9WRA-HT4C')
    await vi.advanceTimersByTimeAsync(20_000)
    expect(useTogether.getState()).toMatchObject({ phase: 'idle', error: 'nobody' })
    relays = false
    await joinSession('K7QM-2XFD-9WRA-HT4C')
    await vi.advanceTimersByTimeAsync(20_000)
    expect(useTogether.getState().error).toBe('relays')
  })

  test('the host vanishing: 30 seconds of reconnecting, back if it returns, otherwise the end', async () => {
    await connected()
    ev.onPeerLeave('h1')
    expect(useTogether.getState().phase).toBe('reconnecting')
    await vi.advanceTimersByTimeAsync(10_000)
    ev.onPeerJoin('h1')
    await flush()
    expect(useTogether.getState().phase).toBe('live')
    ev.onPeerLeave('h1')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(useTogether.getState().phase).toBe('idle')
    expect(h.toasts.at(-1)?.text).toBe('Связь с ведущим потеряна — совместное прослушивание закончилось')
  })

  test('a full room is said plainly', async () => {
    await joinSession('K7QM-2XFD-9WRA-HT4C')
    ev.onError('full')
    expect(useTogether.getState()).toMatchObject({ phase: 'idle', error: 'full' })
  })

  test('a code that is not one is refused before anything goes on the network', async () => {
    await joinSession('привет')
    expect(useTogether.getState()).toMatchObject({ phase: 'idle', error: 'code' })
    expect(sent.length).toBe(0)
  })
})

describe('multi-platform tracks (SoundCloud, YouTube, Spotify)', () => {
  test('encodes VK, SoundCloud, YouTube, and Spotify IDs cleanly while keeping local files display-only', () => {
    const scTrack = { service: 'sc', id: 402, ownerId: 501, key: 'sc_402', artist: 'Night Owl', title: 'midnight demo', duration: 201 } as Track
    expect(toWire(scTrack)).toEqual({ owner: 0, id: 402, service: 'sc', title: 'midnight demo', artist: 'Night Owl', duration: 201 })

    const ytTrack = { service: 'youtube', id: 99, ownerId: 0, key: 'yt_dQw4w9WgXcQ', youtubeId: 'dQw4w9WgXcQ', artist: 'Rick', title: 'Clip', duration: 213 } as Track
    expect(toWire(ytTrack)).toEqual({ owner: 0, id: 99, service: 'youtube', externalId: 'dQw4w9WgXcQ', title: 'Clip', artist: 'Rick', duration: 213 })

    const spTrack = { service: 'spotify', id: 12, ownerId: 0, key: 'sp_4cOdK2wGLETKBW3PvgPWqT', spotifyId: '4cOdK2wGLETKBW3PvgPWqT', artist: 'Star', title: 'Hit', duration: 195 } as Track
    expect(toWire(spTrack)).toEqual({ owner: 0, id: 12, service: 'spotify', externalId: '4cOdK2wGLETKBW3PvgPWqT', title: 'Hit', artist: 'Star', duration: 195 })

    const localTrack = { ...trackOf(-2001, 5), localPath: 'C:\\Music\\a.mp3', key: 'local_1' } as Track
    expect(toWire(localTrack)).toEqual({ owner: 0, id: 0, title: 'Ночной город', artist: 'Северный ветер', duration: 214 })
  })

  test('resolves and plays SoundCloud, YouTube, and Spotify tracks on the listener side', async () => {
    await joinSession('K7QM-2XFD-9WRA-HT4C')
    ev.onPeerJoin('h1')
    await flush()
    ev.onMessage({ v: 1, type: 'welcome', host: 'Дима', listeners: 1 }, 'h1')

    ev.onMessage({ v: 1, type: 'state', seq: 1, track: { owner: 0, id: 402, service: 'sc', title: 'SC Beat', artist: 'Night Owl', duration: 201 }, position: 15, playing: true, at: Date.now() }, 'h1')
    await flush()
    expect(h.calls.at(-1)).toBe('playList sc_402 at=15 playing')

    ev.onMessage({ v: 1, type: 'state', seq: 2, track: { owner: 0, id: 1, service: 'youtube', externalId: 'dQw4w9WgXcQ', title: 'Clip', artist: 'Rick', duration: 213 }, position: 22, playing: true, at: Date.now() }, 'h1')
    await flush()
    expect(h.calls.at(-1)).toBe('playList yt_dQw4w9WgXcQ at=22 playing')

    ev.onMessage({ v: 1, type: 'state', seq: 3, track: { owner: 0, id: 1, service: 'spotify', externalId: '4cOdK2wGLETKBW3PvgPWqT', title: 'Spotify Hit', artist: 'Star', duration: 195 }, position: 30, playing: true, at: Date.now() }, 'h1')
    await flush()
    expect(h.calls.at(-1)).toBe('playList sp_4cOdK2wGLETKBW3PvgPWqT at=30 playing')
  })

  test('tells the listener to connect the platform when signed out and auto-plays once signed in', async () => {
    useSpotifySession.setState({ phase: 'signed-out', regionBlocked: false })
    await joinSession('K7QM-2XFD-9WRA-HT4C')
    ev.onPeerJoin('h1')
    await flush()
    ev.onMessage({ v: 1, type: 'welcome', host: 'Дима', listeners: 1 }, 'h1')

    ev.onMessage({ v: 1, type: 'state', seq: 1, track: { owner: 0, id: 1, service: 'spotify', externalId: '4cOdK2wGLETKBW3PvgPWqT', title: 'Spotify Hit', artist: 'Star', duration: 195 }, position: 10, playing: true, at: Date.now() }, 'h1')
    await flush()
    expect(useTogether.getState()).toMatchObject({
      unavailable: true,
      unavailableReason: 'needs-auth',
      unavailableService: 'spotify',
    })
    expect(h.toasts.at(-1)?.text).toContain('Spotify')

    // Signing into Spotify automatically resolves and starts the host track.
    useSpotifySession.setState({ phase: 'signed-in', regionBlocked: false })
    await flush()
    expect(useTogether.getState()).toMatchObject({
      unavailable: false,
      unavailableReason: null,
      unavailableService: null,
    })
    expect(h.calls.at(-1)).toBe('playList sp_4cOdK2wGLETKBW3PvgPWqT at=10 playing')
  })

  test('broadcasts hidden Spotify WebView playback when Spotify owns the host player', async () => {
    await startHosting()
    useSpotify.setState({
      owner: true,
      playing: true,
      at: Date.now(),
      track: {
        trackId: '4cOdK2wGLETKBW3PvgPWqT',
        title: 'Spotify Live',
        artist: 'Artist',
        album: 'Album',
        position: 44,
        duration: 210,
        liked: null,
        shuffle: false,
        repeat: 'off',
        volume: 1,
      },
    })
    expect(sentAll('state').at(-1)).toMatchObject({
      track: { service: 'spotify', externalId: '4cOdK2wGLETKBW3PvgPWqT', title: 'Spotify Live' },
      playing: true,
      position: 44,
    })
  })

  test('host with Spotify owner and null track never broadcasts a stale usePlayer track', async () => {
    usePlayer.setState({ current: trackOf(-2001, 5123), isPlaying: false, position: 12 })
    useSpotify.setState({ owner: true, playing: false, track: null, at: Date.now() })
    await startHosting()
    ev.onPeerJoin('p1')
    ev.onMessage({ v: 1, type: 'hello', name: 'Саша' }, 'p1')
    expect(sentTo('p1', 'state').at(-1)).toMatchObject({ track: null, playing: false })
  })

  test('listener clears needs-auth state when host stops playback and skips unplayable Spotify tracks', async () => {
    useSpotifySession.setState({ phase: 'signed-out', regionBlocked: false })
    await joinSession('K7QM-2XFD-9WRA-HT4C')
    ev.onPeerJoin('h1')
    await flush()
    ev.onMessage({ v: 1, type: 'welcome', host: 'Дима', listeners: 1 }, 'h1')

    ev.onMessage({ v: 1, type: 'state', seq: 1, track: { owner: 0, id: 1, service: 'spotify', externalId: '4cOdK2wGLETKBW3PvgPWqT', title: 'Spotify Hit', artist: 'Star', duration: 195 }, position: 10, playing: true, at: Date.now() }, 'h1')
    await flush()
    expect(useTogether.getState().unavailableReason).toBe('needs-auth')

    // Host stops playback -> stale needs-auth banner must clear cleanly.
    ev.onMessage({ v: 1, type: 'state', seq: 2, track: null, position: 0, playing: false, at: Date.now() }, 'h1')
    await flush()
    expect(useTogether.getState()).toMatchObject({
      unavailable: false,
      unavailableReason: null,
      unavailableService: null,
    })
  })

  test('a local/display-only track is never looked up in VK', async () => {
    h.offline = true
    h.searched = 0
    await expect(resolveTrack({ owner: 0, id: 0, title: 'midnight demo', artist: 'Night Owl', duration: 201 })).resolves.toBeNull()
    expect(h.searched).toBe(0)
    h.offline = false
  })
})
