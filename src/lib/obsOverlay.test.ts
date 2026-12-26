import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Track } from '../vk/models'

const h = vi.hoisted(() => ({
  tauri: true,
  calls: [] as Array<{ cmd: string; args?: Record<string, unknown> }>,
  configureError: null as string | null,
  rejectInvoke: false,
}))

vi.mock('./tauri', () => ({
  isTauri: () => h.tauri,
  invoke: async (cmd: string, args?: Record<string, unknown>) => {
    h.calls.push({ cmd, args })
    if (h.rejectInvoke) throw new Error('ipc failed')
    if (cmd === 'obs_overlay_configure') {
      const cfg = (args?.config ?? {}) as { enabled?: boolean; port?: number }
      const port = cfg.port ?? 47312
      const enabled = Boolean(cfg.enabled)
      return {
        enabled,
        running: enabled && !h.configureError,
        port,
        url: `http://127.0.0.1:${port}/overlay`,
        jsonUrl: `http://127.0.0.1:${port}/now-playing.json`,
        txtUrl: `http://127.0.0.1:${port}/now-playing.txt`,
        error: h.configureError,
      }
    }
    if (cmd === 'obs_overlay_status') {
      return {
        enabled: false,
        running: false,
        port: 47312,
        url: 'http://127.0.0.1:47312/overlay',
        jsonUrl: 'http://127.0.0.1:47312/now-playing.json',
        txtUrl: 'http://127.0.0.1:47312/now-playing.txt',
        error: null,
      }
    }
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
const {
  DEFAULT_OBS_OVERLAY,
  OBS_DISPLAY_MODES,
  OBS_OVERLAY_STYLES,
  buildObsTrackUpdate,
  buildSpotifyObsTrackUpdate,
  configureObsOverlay,
  getObsOverlayStatus,
  obsRecommendedSize,
  resolveAccentHex,
  sanitizeObsOverlaySettings,
  startObsOverlaySync,
  useObsOverlayStatus,
} = await import('./obsOverlay')
import type { ObsOverlaySettings } from './obsOverlay'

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
  h.configureError = null
  h.rejectInvoke = false
  useSettings.setState({ accent: 'auto' })
  useEqualizer.getState().resetSpeed()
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
  useObsOverlayStatus.setState({
    enabled: false,
    running: false,
    port: DEFAULT_OBS_OVERLAY.port,
    url: `http://127.0.0.1:${DEFAULT_OBS_OVERLAY.port}/overlay`,
    jsonUrl: `http://127.0.0.1:${DEFAULT_OBS_OVERLAY.port}/now-playing.json`,
    txtUrl: `http://127.0.0.1:${DEFAULT_OBS_OVERLAY.port}/now-playing.txt`,
    error: null,
  })
})

afterEach(() => {
  stopSync?.()
  stopSync = null
  vi.useRealTimers()
})

describe('sanitizeObsOverlaySettings', () => {
  test('returns defaults for invalid or missing inputs', () => {
    expect(OBS_OVERLAY_STYLES).toEqual(['island', 'card', 'minimal'])
    expect(OBS_DISPLAY_MODES).toEqual(['always', 'onChange'])
    expect(DEFAULT_OBS_OVERLAY).toEqual({
      enabled: false,
      port: 47312,
      style: 'island',
      displayMode: 'always',
      showPlatform: true,
      showBrand: true,
      hideOnPauseSec: 0,
    })

    expect(sanitizeObsOverlaySettings(null)).toEqual(DEFAULT_OBS_OVERLAY)
    expect(sanitizeObsOverlaySettings(undefined)).toEqual(DEFAULT_OBS_OVERLAY)
    expect(sanitizeObsOverlaySettings('bad')).toEqual(DEFAULT_OBS_OVERLAY)
    expect(sanitizeObsOverlaySettings([])).toEqual(DEFAULT_OBS_OVERLAY)
  })

  test('validates, clamps, and normalizes every field', () => {
    expect(
      sanitizeObsOverlaySettings({
        enabled: true,
        port: 48000,
        style: 'card',
        displayMode: 'onChange',
        showPlatform: false,
        showBrand: false,
        hideOnPauseSec: 15,
      }),
    ).toEqual({
      enabled: true,
      port: 48000,
      style: 'card',
      displayMode: 'onChange',
      showPlatform: false,
      showBrand: false,
      hideOnPauseSec: 15,
    })

    expect(
      sanitizeObsOverlaySettings({
        enabled: 'yes',
        port: 80,
        style: 'neon',
        displayMode: 'sometimes',
        showPlatform: 0,
        showBrand: null,
        hideOnPauseSec: 999,
      }),
    ).toEqual({
      enabled: false,
      port: 1024,
      style: 'island',
      displayMode: 'always',
      showPlatform: true,
      showBrand: true,
      hideOnPauseSec: 300,
    })

    expect(sanitizeObsOverlaySettings({ port: 0, hideOnPauseSec: -5 })).toMatchObject({
      port: 47312,
      hideOnPauseSec: 0,
    })
    expect(sanitizeObsOverlaySettings({ port: 70000, hideOnPauseSec: Number.NaN })).toMatchObject({
      port: 65535,
      hideOnPauseSec: 0,
    })
  })
})

describe('obsRecommendedSize & resolveAccentHex', () => {
  test('returns crisp 2x HiDPI studio dimensions for each overlay style', () => {
    expect(obsRecommendedSize('island')).toEqual({ width: 920, height: 220 })
    expect(obsRecommendedSize('card')).toEqual({ width: 960, height: 272 })
    expect(obsRecommendedSize('minimal')).toEqual({ width: 920, height: 192 })
  })

  test('normalizes hex and CSS rgb() colors to lowercase #rrggbb with fallback', () => {
    expect(resolveAccentHex('#FF375F')).toBe('#ff375f')
    expect(resolveAccentHex('#abc')).toBe('#aabbcc')
    expect(resolveAccentHex('rgb(30 220 210)')).toBe('#1edcd2')
    expect(resolveAccentHex('rgba(168, 85, 247, 0.9)')).toBe('#a855f7')
    expect(resolveAccentHex('not-a-color')).toBe('#a855f7')
    expect(resolveAccentHex(null)).toBe('#a855f7')
  })
})

describe('buildObsTrackUpdate', () => {
  test('returns null for missing track or blank title', () => {
    expect(buildObsTrackUpdate(null, { playing: true, position: 0, duration: 100 })).toBeNull()
    expect(
      buildObsTrackUpdate(makeTrack({ title: '   ' }), { playing: true, position: 0, duration: 100 }),
    ).toBeNull()
  })

  test('builds payload for VK, SoundCloud, YouTube, and Spotify tracks', () => {
    const vk = buildObsTrackUpdate(makeTrack(), {
      playing: true,
      position: 42,
      duration: 285,
      playbackRate: 1.25,
      accent: '#ff375f',
    })
    expect(vk).toEqual({
      title: 'Группа крови',
      artist: 'Кино',
      service: 'vk',
      serviceName: 'VK Музыка',
      coverUrl: 'https://sun9-1.userapi.com/l.jpg',
      coverUrls: [
        'https://sun9-1.userapi.com/l.jpg',
        'https://sun9-1.userapi.com/m.jpg',
        'https://sun9-1.userapi.com/s.jpg',
      ],
      accent: '#ff375f',
      durationSec: 285,
      positionSec: 42,
      playbackRate: 1.25,
      playing: true,
    })

    const sc = buildObsTrackUpdate(
      makeTrack({
        service: 'sc',
        key: 'sc_7',
        cover: { s: 'https://i1.sndcdn.com/s.jpg', m: 'https://i1.sndcdn.com/m.jpg', l: '' },
      }),
      { playing: true, position: 10, duration: 180, playbackRate: 0.85, accent: 'rgb(255 85 0)' },
    )
    expect(sc).toMatchObject({
      service: 'sc',
      serviceName: 'SoundCloud',
      coverUrl: 'https://i1.sndcdn.com/m.jpg',
      accent: '#ff5500',
      playbackRate: 0.85,
    })

    const ytLive = buildObsTrackUpdate(
      makeTrack({
        service: 'youtube',
        youtubeId: 'dQw4w9WgXcQ',
        isLive: true,
        cover: { s: '', m: '', l: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg' },
      }),
      { playing: true, position: 33, duration: 999, playbackRate: 1.5 },
    )
    expect(ytLive).toMatchObject({
      service: 'youtube',
      serviceName: 'YouTube',
      durationSec: 0,
      playbackRate: 1,
      coverUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
    })

    const sp = buildObsTrackUpdate(
      makeTrack({
        service: 'spotify',
        spotifyId: '4cOdK2wGLETKBW3PvgPWqT',
        cover: { s: '', m: '', l: 'https://i.scdn.co/image/cover.jpg' },
      }),
      { playing: true, position: 12, duration: 213, playbackRate: 1.25 },
    )
    expect(sp).toMatchObject({
      service: 'spotify',
      serviceName: 'Spotify',
      playbackRate: 1,
      coverUrl: 'https://i.scdn.co/image/cover.jpg',
    })
  })

  test('builds payload for local tracks and preserves local ytstream cover URLs while rejecting unsafe schemes', () => {
    const token = 'a'.repeat(64)
    const localWithCover = buildObsTrackUpdate(
      makeTrack({
        service: 'vk',
        localPath: 'C:\\Music\\Alcyrel\\song.mp3',
        cover: {
          s: `http://ytstream.localhost/local/cover/${token}`,
          m: `http://ytstream.localhost/local/cover/${token}`,
          l: `http://ytstream.localhost/local/cover/${token}`,
        },
      }),
      { playing: true, position: 15, duration: 200, playbackRate: 0.9 },
    )
    expect(localWithCover).toMatchObject({
      service: 'local',
      serviceName: 'Локальный',
      coverUrl: `http://ytstream.localhost/local/cover/${token}`,
      playbackRate: 0.9,
    })

    const unsafeCover = buildObsTrackUpdate(
      makeTrack({
        localPath: 'C:\\Music\\Alcyrel\\song.mp3',
        cover: {
          s: 'file:///C:/Windows/win.ini',
          m: 'http://127.0.0.1:8080/secret.png',
          l: 'javascript:alert(1)',
        },
      }),
      { playing: true, position: 0, duration: 120 },
    )
    expect(unsafeCover?.coverUrl).toBeNull()

    const ytSchemeLocal = buildObsTrackUpdate(
      makeTrack({
        localPath: 'C:\\Music\\Alcyrel\\song2.mp3',
        cover: {
          s: `ytstream://localhost/local/cover/${token}`,
          m: '',
          l: '',
        },
      }),
      { playing: true, position: 0, duration: 120 },
    )
    expect(ytSchemeLocal?.coverUrl).toBe(`ytstream://localhost/local/cover/${token}`)
  })

  test('builds payload via buildSpotifyObsTrackUpdate and rejects blank titles', () => {
    expect(buildSpotifyObsTrackUpdate(null, true, 0)).toBeNull()
    expect(
      buildSpotifyObsTrackUpdate(
        {
          trackId: '4cOdK2wGLETKBW3PvgPWqT',
          title: 'Never Gonna Give You Up',
          artist: 'Rick Astley',
          album: 'Whenever You Need Somebody',
          coverLarge: 'https://i.scdn.co/image/rick.jpg',
          position: 10,
          duration: 213,
          liked: true,
          shuffle: false,
          repeat: 'off',
          volume: 1,
        },
        true,
        24,
        '#1ed760',
      ),
    ).toEqual({
      title: 'Never Gonna Give You Up',
      artist: 'Rick Astley',
      service: 'spotify',
      serviceName: 'Spotify',
      coverUrl: 'https://i.scdn.co/image/rick.jpg',
      coverUrls: ['https://i.scdn.co/image/rick.jpg'],
      accent: '#1ed760',
      durationSec: 213,
      positionSec: 24,
      playbackRate: 1,
      playing: true,
    })
  })

  test('clamps extreme playback rates and invalid positions safely', () => {
    const res = buildObsTrackUpdate(makeTrack(), {
      playing: true,
      position: 999,
      duration: 120,
      playbackRate: 9.0,
    })
    expect(res?.positionSec).toBe(120)
    expect(res?.playbackRate).toBe(3)
  })
})

describe('startObsOverlaySync', () => {
  function createSettingsHarness(initial: ObsOverlaySettings) {
    let current = { ...initial }
    const listeners = new Set<(next: ObsOverlaySettings, prev: ObsOverlaySettings) => void>()
    return {
      get: () => current,
      subscribe: (fn: (next: ObsOverlaySettings, prev: ObsOverlaySettings) => void) => {
        listeners.add(fn)
        return () => {
          listeners.delete(fn)
        }
      },
      set: (patch: Partial<ObsOverlaySettings>) => {
        const prev = current
        current = { ...current, ...patch }
        for (const fn of listeners) fn(current, prev)
      },
    }
  }

  test('stays silent while disabled, starts server on enable, syncs track & config updates, and stops on disable', async () => {
    const harness = createSettingsHarness(DEFAULT_OBS_OVERLAY)
    stopSync = startObsOverlaySync(harness.get, harness.subscribe)

    usePlayer.setState({ current: makeTrack(), isPlaying: true, position: 12, duration: 285 })
    vi.advanceTimersByTime(500)
    expect(h.calls).toEqual([])

    // Enable OBS overlay -> configures backend & updates status store + pushes active track.
    harness.set({ enabled: true })
    await vi.runAllTimersAsync()

    const configureCalls = h.calls.filter((c) => c.cmd === 'obs_overlay_configure')
    const updateCalls = h.calls.filter((c) => c.cmd === 'obs_overlay_update')
    expect(configureCalls).toHaveLength(1)
    expect(configureCalls[0].args?.config).toEqual({ ...DEFAULT_OBS_OVERLAY, enabled: true })
    expect(useObsOverlayStatus.getState()).toMatchObject({
      enabled: true,
      running: true,
      port: 47312,
      url: 'http://127.0.0.1:47312/overlay',
    })
    expect(updateCalls.length).toBeGreaterThanOrEqual(1)
    expect(updateCalls.at(-1)?.args?.update).toMatchObject({
      title: 'Группа крови',
      artist: 'Кино',
      service: 'vk',
      serviceName: 'VK Музыка',
      playing: true,
    })

    // Style change reconfigures live without disabling.
    harness.set({ style: 'card', showBrand: false })
    await vi.runAllTimersAsync()
    expect(h.calls.filter((c) => c.cmd === 'obs_overlay_configure')).toHaveLength(2)

    // Disable stops the server cleanly.
    harness.set({ enabled: false })
    await vi.runAllTimersAsync()
    const lastCfg = h.calls.filter((c) => c.cmd === 'obs_overlay_configure').at(-1)
    expect(lastCfg?.args?.config).toMatchObject({ enabled: false })
    expect(useObsOverlayStatus.getState().running).toBe(false)
  })

  test('switches cleanly to live Spotify playback and ignores steady 250ms ticks without seek jumps', async () => {
    const harness = createSettingsHarness({ ...DEFAULT_OBS_OVERLAY, enabled: true })
    stopSync = startObsOverlaySync(harness.get, harness.subscribe)
    await vi.runAllTimersAsync()
    h.calls.length = 0

    usePlayer.setState({ current: makeTrack({ title: 'VK Song' }), isPlaying: true, position: 10, duration: 200 })
    vi.advanceTimersByTime(200)
    expect(h.calls.filter((c) => c.cmd === 'obs_overlay_update')).toHaveLength(1)

    // Steady playback ticks do not spam IPC.
    vi.advanceTimersByTime(1000)
    usePlayer.setState({ position: 11 })
    vi.advanceTimersByTime(1000)
    usePlayer.setState({ position: 12 })
    vi.advanceTimersByTime(250)
    expect(h.calls.filter((c) => c.cmd === 'obs_overlay_update')).toHaveLength(1)

    // Seek jump > 2s triggers an update.
    usePlayer.setState({ position: 95 })
    vi.advanceTimersByTime(200)
    expect(h.calls.filter((c) => c.cmd === 'obs_overlay_update')).toHaveLength(2)

    // Spotify claims ownership.
    useSpotify.setState({
      owner: true,
      playing: true,
      at: Date.now(),
      track: {
        trackId: '4cOdK2wGLETKBW3PvgPWqT',
        title: 'Spotify Track',
        artist: 'Artist SP',
        album: 'Album',
        coverLarge: 'https://i.scdn.co/image/sp.jpg',
        position: 5,
        duration: 190,
        liked: null,
        shuffle: false,
        repeat: 'off',
        volume: 1,
      },
    })
    vi.advanceTimersByTime(200)
    const lastUpdate = h.calls.filter((c) => c.cmd === 'obs_overlay_update').at(-1)
    expect(lastUpdate?.args?.update).toMatchObject({
      title: 'Spotify Track',
      artist: 'Artist SP',
      service: 'spotify',
      serviceName: 'Spotify',
      coverUrl: 'https://i.scdn.co/image/sp.jpg',
      playing: true,
    })
  })

  test('does not flicker paused while loading the next track and sends idle state when cleared', async () => {
    const harness = createSettingsHarness({ ...DEFAULT_OBS_OVERLAY, enabled: true })
    stopSync = startObsOverlaySync(harness.get, harness.subscribe)
    await vi.runAllTimersAsync()
    h.calls.length = 0

    usePlayer.setState({
      current: makeTrack({ id: 1, key: '1_1', title: 'Track 1' }),
      isPlaying: true,
      isLoading: false,
      position: 5,
      duration: 180,
    })
    vi.advanceTimersByTime(200)
    expect(h.calls.filter((c) => c.cmd === 'obs_overlay_update')).toHaveLength(1)

    usePlayer.setState({
      current: makeTrack({ id: 2, key: '1_2', title: 'Track 2' }),
      isPlaying: false,
      isLoading: true,
      position: 0,
      duration: 210,
    })
    vi.advanceTimersByTime(400)
    expect(h.calls.filter((c) => c.cmd === 'obs_overlay_update')).toHaveLength(1)

    usePlayer.setState({ current: null, isPlaying: false, isLoading: false, position: 0, duration: 0 })
    vi.advanceTimersByTime(200)
    const lastUpdate = h.calls.filter((c) => c.cmd === 'obs_overlay_update').at(-1)
    expect(lastUpdate?.args?.update).toMatchObject({
      title: '',
      artist: '',
      playing: false,
    })
  })

  test('propagates speed & accent changes to obs_overlay_update and surfaces bind errors in status', async () => {
    const harness = createSettingsHarness({ ...DEFAULT_OBS_OVERLAY, enabled: true })
    stopSync = startObsOverlaySync(harness.get, harness.subscribe)
    await vi.runAllTimersAsync()
    h.calls.length = 0

    usePlayer.setState({ current: makeTrack(), isPlaying: true, position: 10, duration: 200 })
    vi.advanceTimersByTime(200)
    expect(h.calls.filter((c) => c.cmd === 'obs_overlay_update')).toHaveLength(1)

    useEqualizer.getState().toggleNightcore()
    vi.advanceTimersByTime(200)
    expect(h.calls.filter((c) => c.cmd === 'obs_overlay_update').at(-1)?.args?.update).toMatchObject({
      playbackRate: 1.25,
    })

    useSettings.setState({ accent: '#0a84ff' })
    vi.advanceTimersByTime(200)
    expect(h.calls.filter((c) => c.cmd === 'obs_overlay_update').at(-1)?.args?.update).toMatchObject({
      accent: '#0a84ff',
    })

    h.configureError = 'Порт 48000 уже занят другой программой'
    const errStatus = await configureObsOverlay({ ...DEFAULT_OBS_OVERLAY, enabled: true, port: 48000 })
    expect(errStatus).toMatchObject({
      enabled: true,
      running: false,
      port: 48000,
      error: 'Порт 48000 уже занят другой программой',
    })

    h.configureError = null
    const queried = await getObsOverlayStatus()
    expect(queried.port).toBe(47312)
  })

  test('holds previous Spotify track briefly when Spotify track drops to null mid-transition', async () => {
    const harness = createSettingsHarness({ ...DEFAULT_OBS_OVERLAY, enabled: true })
    stopSync = startObsOverlaySync(harness.get, harness.subscribe)
    await vi.runAllTimersAsync()
    h.calls.length = 0

    useSpotify.setState({
      owner: true,
      playing: true,
      at: Date.now(),
      track: {
        trackId: '4cOdK2wGLETKBW3PvgPWqT',
        title: 'First Track',
        artist: 'Artist',
        album: 'Album',
        coverLarge: 'https://i.scdn.co/image/1.jpg',
        position: 10,
        duration: 200,
        liked: null,
        shuffle: false,
        repeat: 'off',
        volume: 1,
      },
    })
    vi.advanceTimersByTime(200)
    expect(h.calls.filter((c) => c.cmd === 'obs_overlay_update')).toHaveLength(1)

    // Mid-switch null track while Spotify still owns playback must not blank the overlay.
    useSpotify.setState({ owner: true, playing: false, track: null, at: Date.now() })
    vi.advanceTimersByTime(500)
    expect(h.calls.filter((c) => c.cmd === 'obs_overlay_update')).toHaveLength(1)
  })

  test('is a no-op outside Tauri', async () => {
    h.tauri = false
    const harness = createSettingsHarness({ ...DEFAULT_OBS_OVERLAY, enabled: true })
    stopSync = startObsOverlaySync(harness.get, harness.subscribe)
    usePlayer.setState({ current: makeTrack(), isPlaying: true, position: 5, duration: 200 })
    await vi.runAllTimersAsync()
    expect(h.calls).toEqual([])
  })
})
