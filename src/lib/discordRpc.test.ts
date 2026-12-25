import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Track } from '../vk/models'

const h = vi.hoisted(() => ({
  tauri: true,
  calls: [] as Array<{ cmd: string; args?: Record<string, unknown> }>,
  statusResponse: { configured: true, connected: false },
  rejectInvoke: false,
}))

vi.mock('./tauri', () => ({
  isTauri: () => h.tauri,
  invoke: async (cmd: string, args?: Record<string, unknown>) => {
    h.calls.push({ cmd, args })
    if (h.rejectInvoke) throw new Error('ipc failed')
    if (cmd === 'discord_rpc_status') return h.statusResponse
    if (cmd === 'discord_rpc_update') return true
    return null
  },
  listen: vi.fn(async () => () => {}),
}))

vi.mock('./persist', () => ({
  loadJSON: async () => null,
  saveJSON: async () => {},
  debouncedSaver: () => ({ save() {}, flush() {} }),
  registerBeforeUnload: () => {},
}))

class FakeAudio extends EventTarget {
  preload = 'auto'
  src = ''
  paused = true
  ended = false
  muted = false
  volume = 1
  currentTime = 0
  duration = 0
  readyState = 4
  buffered = { length: 0, start: () => 0, end: () => 0 }
  play() {
    this.paused = false
    return Promise.resolve()
  }
  pause() {
    this.paused = true
  }
  load() {}
  removeAttribute() {
    this.src = ''
  }
}
;(globalThis as Record<string, unknown>).Audio = FakeAudio

const { useSettings } = await import('./settings')
const { useEqualizer } = await import('../player/equalizer')
const { usePlayer } = await import('../player/store')
const { useSpotify } = await import('../spotify/runtime')
const { useTogether } = await import('../together/session')
const { activeTogetherJoinUrl, buildDiscordPayload, getDiscordRpcStatus, startDiscordRpcSync } = await import('./discordRpc')

const makeTrack = (patch: Partial<Track> = {}): Track => ({
  service: 'vk',
  id: 456239017,
  ownerId: -2000123456,
  key: '-2000123456_456239017',
  artist: 'Кино',
  title: 'Группа крови',
  duration: 285,
  urlFetchedAt: Date.now(),
  cover: {
    s: 'https://sun9-1.userapi.com/s.jpg',
    m: 'https://sun9-1.userapi.com/m.jpg',
    l: 'https://sun9-1.userapi.com/l.jpg',
  },
  album: { id: 1, ownerId: -2000123456, title: 'Группа крови' },
  explicit: false,
  artists: [{ name: 'Кино' }],
  playable: true,
  hasLyrics: true,
  liked: false,
  ...patch,
})

let stopSync: (() => void) | null = null

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-01-01T12:00:00Z'))
  h.tauri = true
  h.calls.length = 0
  h.statusResponse = { configured: true, connected: false }
  h.rejectInvoke = false
  useSettings.setState({ discordRpc: true, discordRpcTogether: true })
  useEqualizer.getState().resetSpeed()
  useTogether.setState(useTogether.getInitialState(), true)
  usePlayer.setState({
    current: null,
    isPlaying: false,
    isLoading: false,
    position: 0,
    duration: 0,
  })
  useSpotify.setState({
    status: { open: false },
    owner: false,
    playing: false,
    track: null,
    at: Date.now(),
  })
})

afterEach(() => {
  stopSync?.()
  stopSync = null
  vi.useRealTimers()
})

describe('buildDiscordPayload', () => {
  test('returns null for missing track or blank title', () => {
    expect(buildDiscordPayload(null, { playing: true, position: 0, duration: 100 })).toBeNull()
    expect(
      buildDiscordPayload(makeTrack({ title: '   ' }), { playing: true, position: 0, duration: 100 }),
    ).toBeNull()
  })

  test('builds payload for VK tracks', () => {
    const payload = buildDiscordPayload(makeTrack(), { playing: true, position: 42, duration: 285 })
    expect(payload).toEqual({
      title: 'Группа крови',
      artist: 'Кино',
      album: 'Группа крови',
      serviceName: 'VK Музыка',
      coverUrl: 'https://sun9-1.userapi.com/l.jpg',
      trackUrl: 'https://vk.com/audio-2000123456_456239017',
      joinUrl: null,
      durationSec: 285,
      positionSec: 42,
      playing: true,
    })
  })

  test('builds payload for SoundCloud tracks and omits bare homepage fallback', () => {
    const withPermalink = makeTrack({
      service: 'sc',
      id: 99,
      key: 'sc_99',
      album: undefined,
      permalink: 'https://soundcloud.com/artist/wave',
      cover: { s: 'https://i1.sndcdn.com/s.jpg', m: 'https://i1.sndcdn.com/m.jpg', l: '' },
    })
    expect(buildDiscordPayload(withPermalink, { playing: true, position: 10, duration: 180 })).toEqual({
      title: 'Группа крови',
      artist: 'Кино',
      album: null,
      serviceName: 'SoundCloud',
      coverUrl: 'https://i1.sndcdn.com/m.jpg',
      trackUrl: 'https://soundcloud.com/artist/wave',
      joinUrl: null,
      durationSec: 180,
      positionSec: 10,
      playing: true,
    })

    const withoutPermalink = makeTrack({ service: 'sc', id: 100, key: 'sc_100', permalink: undefined })
    expect(buildDiscordPayload(withoutPermalink, { playing: false, position: 0, duration: 180 })?.trackUrl).toBeNull()
  })

  test('builds payload for Spotify and YouTube tracks', () => {
    const spotifyTrack = makeTrack({
      service: 'spotify',
      key: 'sp_1',
      spotifyId: '4cOdK2wGLETKBW3PvgPWqT',
      permalink: undefined,
      cover: { s: 'https://i.scdn.co/s.jpg', m: 'https://i.scdn.co/m.jpg', l: 'https://i.scdn.co/l.jpg' },
    })
    const sp = buildDiscordPayload(spotifyTrack, { playing: true, position: 30, duration: 213 })
    expect(sp?.serviceName).toBe('Spotify')
    expect(sp?.trackUrl).toBe('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT')
    expect(sp?.coverUrl).toBe('https://i.scdn.co/l.jpg')

    const ytTrack = makeTrack({
      service: 'youtube',
      key: 'yt_1',
      youtubeId: 'dQw4w9WgXcQ',
      permalink: undefined,
      cover: {
        s: 'http://ytstream.localhost/img?u=https%3A%2F%2Fi.ytimg.com%2Fs.jpg',
        m: 'http://ytstream.localhost/img?u=https%3A%2F%2Fi.ytimg.com%2Fm.jpg',
        l: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
      },
    })
    const yt = buildDiscordPayload(ytTrack, { playing: true, position: 15, duration: 212 })
    expect(yt?.serviceName).toBe('YouTube')
    expect(yt?.trackUrl).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
    expect(yt?.coverUrl).toBe('https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg')

    // YouTube live stream clears duration so Discord hides progress timestamps.
    const ytLive = buildDiscordPayload(makeTrack({ service: 'youtube', youtubeId: 'abc12345678', isLive: true }), {
      playing: true,
      position: 50,
      duration: 999,
    })
    expect(ytLive?.durationSec).toBe(0)
  })

  test('builds payload for local tracks and never leaks local cover URLs or track links', () => {
    const localTrack = makeTrack({
      service: 'vk',
      localPath: 'C:\\Users\\user\\Music\\Alcyrel\\song.mp3',
      permalink: 'https://vk.com/audio-1_2',
      cover: {
        s: 'local://covers/song.jpg',
        m: 'http://ytstream.localhost/img?u=local',
        l: 'local://covers/song-large.jpg',
      },
    })
    const payload = buildDiscordPayload(localTrack, { playing: true, position: 20, duration: 240 })
    expect(payload).toEqual({
      title: 'Группа крови',
      artist: 'Кино',
      album: 'Группа крови',
      serviceName: 'Локальный файл',
      coverUrl: null,
      trackUrl: null,
      joinUrl: null,
      durationSec: 240,
      positionSec: 20,
      playing: true,
    })
  })

  test('skips ytstream.localhost proxy cover URLs so Discord falls back to alcyrel asset', () => {
    const proxied = makeTrack({
      cover: {
        s: 'http://ytstream.localhost/img?u=a',
        m: 'http://ytstream.localhost/img?u=b',
        l: 'http://ytstream.localhost/img?u=c',
      },
    })
    const payload = buildDiscordPayload(proxied, { playing: true, position: 0, duration: 120 })
    expect(payload?.coverUrl).toBeNull()
  })
})

describe('startDiscordRpcSync lifecycle', () => {
  test('sends update when enabled and playing, and clears immediately when toggled off', () => {
    stopSync = startDiscordRpcSync()
    const track = makeTrack()
    usePlayer.setState({ current: track, isPlaying: true, position: 12, duration: 285 })

    expect(h.calls).toEqual([])
    vi.advanceTimersByTime(400)
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].cmd).toBe('discord_rpc_update')
    expect(h.calls[0].args?.update).toMatchObject({
      title: 'Группа крови',
      playing: true,
      positionSec: 12,
    })

    // Disabling discordRpc clears presence immediately without waiting for debounce.
    useSettings.setState({ discordRpc: false })
    expect(h.calls).toHaveLength(2)
    expect(h.calls[1]).toEqual({ cmd: 'discord_rpc_clear', args: undefined })

    // Re-enabling schedules an update again.
    useSettings.setState({ discordRpc: true, discordRpcTogether: true })
  useEqualizer.getState().resetSpeed()
  useTogether.setState(useTogether.getInitialState(), true)
    vi.advanceTimersByTime(400)
    expect(h.calls).toHaveLength(3)
    expect(h.calls[2].cmd).toBe('discord_rpc_update')
  })

  test('debounces rapid track switches into a single RPC update', () => {
    stopSync = startDiscordRpcSync()
    usePlayer.setState({ current: makeTrack({ id: 1, key: '1_1', title: 'Track 1' }), isPlaying: true, position: 0, duration: 180 })
    vi.advanceTimersByTime(150)
    usePlayer.setState({ current: makeTrack({ id: 2, key: '1_2', title: 'Track 2' }), isPlaying: true, position: 0, duration: 190 })
    vi.advanceTimersByTime(150)
    usePlayer.setState({ current: makeTrack({ id: 3, key: '1_3', title: 'Track 3' }), isPlaying: true, position: 0, duration: 200 })

    expect(h.calls).toEqual([])
    vi.advanceTimersByTime(400)
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].args?.update).toMatchObject({ title: 'Track 3', durationSec: 200 })
  })

  test('does not starve debounce when steady 250ms timeupdate ticks arrive while starting playback', () => {
    stopSync = startDiscordRpcSync()
    usePlayer.setState({ current: makeTrack(), isPlaying: true, position: 0, duration: 285 })

    vi.advanceTimersByTime(250)
    usePlayer.setState({ position: 0.25 })
    vi.advanceTimersByTime(150)

    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].cmd).toBe('discord_rpc_update')
    expect(h.calls[0].args?.update).toMatchObject({ playing: true, positionSec: 0.25 })
  })

  test('holds previous presence without flickering paused while the next track is loading', () => {
    stopSync = startDiscordRpcSync()
    usePlayer.setState({
      current: makeTrack({ id: 1, key: '1_1', title: 'Track 1' }),
      isPlaying: true,
      isLoading: false,
      position: 10,
      duration: 200,
    })
    vi.advanceTimersByTime(400)
    expect(h.calls).toHaveLength(1)

    // Track 2 enters loading state (isLoading: true, isPlaying: false) — should not send paused update.
    usePlayer.setState({
      current: makeTrack({ id: 2, key: '1_2', title: 'Track 2' }),
      isPlaying: false,
      isLoading: true,
      position: 0,
      duration: 210,
    })
    vi.advanceTimersByTime(600)
    expect(h.calls).toHaveLength(1)

    // Once Track 2 starts playing, sends Track 2 directly.
    usePlayer.setState({ isPlaying: true, isLoading: false, position: 0 })
    vi.advanceTimersByTime(400)
    expect(h.calls).toHaveLength(2)
    expect(h.calls[1].args?.update).toMatchObject({ title: 'Track 2', playing: true })
  })

  test('updates on pause/resume and seek jumps > 3s, while ignoring normal playback ticks', () => {
    stopSync = startDiscordRpcSync()
    usePlayer.setState({ current: makeTrack(), isPlaying: true, position: 10, duration: 285 })
    vi.advanceTimersByTime(400)
    expect(h.calls).toHaveLength(1)

    // Steady playback ticks within <= 3s of expected position do not trigger extra IPC calls.
    vi.advanceTimersByTime(1000)
    usePlayer.setState({ position: 11 })
    vi.advanceTimersByTime(1000)
    usePlayer.setState({ position: 12 })
    vi.advanceTimersByTime(500)
    expect(h.calls).toHaveLength(1)

    // Seek jump > 3s re-syncs after debounce.
    usePlayer.setState({ position: 95 })
    vi.advanceTimersByTime(400)
    expect(h.calls).toHaveLength(2)
    expect(h.calls[1].args?.update).toMatchObject({ playing: true, positionSec: 95 })

    // Pause toggle updates presence to paused.
    usePlayer.setState({ isPlaying: false, position: 95 })
    vi.advanceTimersByTime(400)
    expect(h.calls).toHaveLength(3)
    expect(h.calls[2].args?.update).toMatchObject({ playing: false, positionSec: 95 })

    // Resume toggle updates presence back to playing.
    usePlayer.setState({ isPlaying: true, position: 95 })
    vi.advanceTimersByTime(400)
    expect(h.calls).toHaveLength(4)
    expect(h.calls[3].args?.update).toMatchObject({ playing: true, positionSec: 95 })

    // Clearing current track clears presence.
    usePlayer.setState({ current: null, isPlaying: false, position: 0, duration: 0 })
    expect(h.calls).toHaveLength(5)
    expect(h.calls[4].cmd).toBe('discord_rpc_clear')
  })

  test('handles Spotify ownership safely and ignores non-owner Spotify updates', () => {
    stopSync = startDiscordRpcSync()
    const vkTrack = makeTrack({ title: 'VK Song' })
    usePlayer.setState({ current: vkTrack, isPlaying: true, position: 5, duration: 200 })
    vi.advanceTimersByTime(400)
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].args?.update).toMatchObject({ title: 'VK Song', serviceName: 'VK Музыка' })

    // Non-owner Spotify state updates are ignored while VK plays.
    useSpotify.setState({
      owner: false,
      playing: true,
      at: Date.now(),
      track: {
        trackId: '4cOdK2wGLETKBW3PvgPWqT',
        title: 'Ignored Spotify',
        artist: 'Rick',
        album: 'Album',
        coverLarge: 'https://i.scdn.co/image/sp.jpg',
        position: 10,
        duration: 213,
        liked: null,
        shuffle: false,
        repeat: 'off',
        volume: 1,
      },
    })
    vi.advanceTimersByTime(500)
    expect(h.calls).toHaveLength(1)

    // When Spotify claims ownership, presence switches to the live Spotify track.
    useSpotify.setState({ owner: true, at: Date.now() })
    vi.advanceTimersByTime(400)
    expect(h.calls).toHaveLength(2)
    expect(h.calls[1].args?.update).toMatchObject({
      title: 'Ignored Spotify',
      serviceName: 'Spotify',
      trackUrl: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
      coverUrl: 'https://i.scdn.co/image/sp.jpg',
      playing: true,
    })

    // Spotify ad / empty track while owner clears cleanly without throwing.
    useSpotify.setState({ track: null, playing: false })
    expect(h.calls).toHaveLength(3)
    expect(h.calls[2].cmd).toBe('discord_rpc_clear')
  })

  test('ignores non-Tauri environments and swallows IPC errors cleanly', async () => {
    h.tauri = false
    stopSync = startDiscordRpcSync()
    usePlayer.setState({ current: makeTrack(), isPlaying: true, position: 5, duration: 200 })
    vi.advanceTimersByTime(500)
    expect(h.calls).toEqual([])
    expect(await getDiscordRpcStatus()).toEqual({ configured: false, connected: false })

    // In Tauri, rejected invoke calls never cause unhandled rejections.
    stopSync()
    h.tauri = true
    h.rejectInvoke = true
    stopSync = startDiscordRpcSync()
    usePlayer.setState({ current: makeTrack({ id: 9, key: '1_9' }), isPlaying: true, position: 0, duration: 100 })
    vi.advanceTimersByTime(400)
    expect(await getDiscordRpcStatus()).toEqual({ configured: false, connected: false })
  })

  test('returns Discord RPC status from Tauri backend', async () => {
    h.statusResponse = { configured: true, connected: true }
    expect(await getDiscordRpcStatus()).toEqual({ configured: true, connected: true })
  })

  test('publishes joinUrl only for live open code rooms when opted in, and hides private/full/offline rooms', () => {
    const code = 'K7QM-2XFD-9WRA-HT4C'
    const baseRoom = {
      phase: 'live' as const,
      role: 'host' as const,
      code,
      friendsOnly: false,
      offline: false,
      listeners: [],
    }
    expect(activeTogetherJoinUrl(baseRoom, true)).toBe(`https://alcyrel.space/join/#${code}`)
    expect(activeTogetherJoinUrl(baseRoom, false)).toBeNull()
    expect(activeTogetherJoinUrl({ ...baseRoom, friendsOnly: true }, true)).toBeNull()
    expect(activeTogetherJoinUrl({ ...baseRoom, offline: true }, true)).toBeNull()
    expect(activeTogetherJoinUrl({ ...baseRoom, phase: 'connecting' }, true)).toBeNull()
    expect(activeTogetherJoinUrl({ ...baseRoom, role: 'listener' }, true)).toBeNull()
    expect(
      activeTogetherJoinUrl(
        {
          ...baseRoom,
          listeners: Array.from({ length: 5 }, (_, i) => ({
            peer: `p${i}`,
            name: `U${i}`,
            state: 'listening' as const,
          })),
        },
        true,
      ),
    ).toBeNull()

    stopSync = startDiscordRpcSync()
    usePlayer.setState({ current: makeTrack(), isPlaying: true, position: 10, duration: 285 })
    vi.advanceTimersByTime(400)
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].args?.update).toMatchObject({ joinUrl: null })

    // Opening an open live room publishes the alcyrel.space/join/#CODE link.
    useTogether.setState({ phase: 'live', role: 'host', code, friendsOnly: false, offline: false, listeners: [] })
    vi.advanceTimersByTime(400)
    expect(h.calls).toHaveLength(2)
    expect(h.calls[1].args?.update).toMatchObject({ joinUrl: `https://alcyrel.space/join/#${code}` })

    // Turning off discordRpcTogether immediately schedules removal of joinUrl.
    useSettings.setState({ discordRpcTogether: false })
    vi.advanceTimersByTime(400)
    expect(h.calls).toHaveLength(3)
    expect(h.calls[2].args?.update).toMatchObject({ joinUrl: null })

    // Turning it back on restores joinUrl; closing the room removes it again.
    useSettings.setState({ discordRpcTogether: true })
    vi.advanceTimersByTime(400)
    expect(h.calls).toHaveLength(4)
    expect(h.calls[3].args?.update).toMatchObject({ joinUrl: `https://alcyrel.space/join/#${code}` })

    useTogether.setState(useTogether.getInitialState(), true)
    vi.advanceTimersByTime(400)
    expect(h.calls).toHaveLength(5)
    expect(h.calls[4].args?.update).toMatchObject({ joinUrl: null })
  })

  test('scales Discord progress timestamps by playbackRate for Slowed+Reverb / Nightcore and ignores speed for YouTube', () => {
    const slowed = buildDiscordPayload(makeTrack(), {
      playing: true,
      position: 85,
      duration: 170,
      playbackRate: 0.85,
    })
    expect(slowed?.positionSec).toBeCloseTo(100, 5)
    expect(slowed?.durationSec).toBeCloseTo(200, 5)

    const yt = buildDiscordPayload(
      makeTrack({ service: 'youtube', youtubeId: 'dQw4w9WgXcQ' }),
      { playing: true, position: 85, duration: 170, playbackRate: 0.85 },
    )
    expect(yt?.positionSec).toBe(85)
    expect(yt?.durationSec).toBe(170)

    stopSync = startDiscordRpcSync()
    usePlayer.setState({ current: makeTrack(), isPlaying: true, position: 10, duration: 200 })
    vi.advanceTimersByTime(400)
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].args?.update).toMatchObject({ durationSec: 200 })

    // Switching to Nightcore (1.25x) immediately schedules an updated Discord timestamp.
    useEqualizer.getState().toggleNightcore()
    vi.advanceTimersByTime(400)
    expect(h.calls).toHaveLength(2)
    expect((h.calls[1].args?.update as { durationSec: number }).durationSec).toBeCloseTo(160, 5)
  })
})
