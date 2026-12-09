import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { Track } from '../vk/models'

const h = vi.hoisted(() => ({
  broadcasts: [] as Array<Track | null>,
  trayCalls: [] as boolean[],
}))

vi.mock('../lib/tauri', () => ({
  isTauri: () => true,
  invoke: async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'set_close_to_tray') h.trayCalls.push(Boolean(args?.enabled))
    return null
  },
  listen: vi.fn(async () => () => {}),
}))

vi.mock('../lib/persist', () => ({
  loadJSON: async () => null,
  saveJSON: async () => {},
  debouncedSaver: () => ({ save() {}, flush() {} }),
}))

vi.mock('../vk/api', () => ({
  setBroadcast: async (t: Track | null) => {
    h.broadcasts.push(t)
  },
  setMeId: () => {},
  getMeId: () => 1,
  getMe: async () => ({ id: 1, name: 'Test' }),
  getByIds: async (ts: Track[]) => ts,
  getStreamMix: async () => [],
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
  play() { this.paused = false; return Promise.resolve() }
  pause() { this.paused = true }
  load() {}
  removeAttribute() { this.src = '' }
}
;(globalThis as Record<string, unknown>).Audio = FakeAudio

const { useSettings } = await import('../lib/settings')
const { usePlayer } = await import('../player/store')
const { useSession } = await import('./session')
const { startSystemSync } = await import('./systemSync')

const vkTrack = (id: number): Track => ({
  service: 'vk',
  id,
  ownerId: 10,
  key: `10_${id}`,
  artist: 'A',
  title: `T${id}`,
  duration: 120,
  urlFetchedAt: Date.now(),
  explicit: false,
  artists: [{ name: 'A' }],
  playable: true,
  hasLyrics: false,
  liked: false,
})

const scTrack: Track = {
  service: 'sc',
  id: 55,
  ownerId: 5,
  key: 'sc_55',
  artist: 'SC',
  title: 'Wave',
  duration: 120,
  urlFetchedAt: 0,
  explicit: false,
  artists: [{ name: 'SC' }],
  playable: true,
  hasLyrics: false,
  liked: false,
}

let started = false

beforeEach(() => {
  useSettings.setState({ broadcastStatus: false, closeToTray: true })
  useSession.setState({ phase: 'none', user: null })
  usePlayer.setState({ current: null, isPlaying: false })
  if (!started) {
    started = true
    startSystemSync()
  }
  h.broadcasts.length = 0
  h.trayCalls.length = 0
})

describe('startSystemSync VK broadcast behavior', () => {
  test('never calls vk.setBroadcast when VK session is not ready', () => {
    useSettings.setState({ broadcastStatus: true })
    usePlayer.setState({ current: vkTrack(1), isPlaying: true })
    expect(h.broadcasts).toEqual([])
  })

  test('broadcasts immediately on toggle-on while playing, clears on non-VK track or pause', () => {
    const t1 = vkTrack(1)
    useSession.setState({ phase: 'ready' })
    usePlayer.setState({ current: t1, isPlaying: true })
    expect(h.broadcasts).toEqual([])

    // Toggling broadcast ON mid-track broadcasts the active VK track right away.
    useSettings.setState({ broadcastStatus: true })
    expect(h.broadcasts).toEqual([t1])

    // Switching to a SoundCloud track clears the VK status broadcast.
    usePlayer.setState({ current: scTrack, isPlaying: true })
    expect(h.broadcasts).toEqual([t1, null])

    // Switching back to VK broadcasts again, and pausing clears it.
    const t2 = vkTrack(2)
    usePlayer.setState({ current: t2, isPlaying: true, isLoading: false })
    expect(h.broadcasts).toEqual([t1, null, t2])
    usePlayer.setState({ isPlaying: false, isLoading: false })
    expect(h.broadcasts).toEqual([t1, null, t2, null])
  })

  test('does not flicker setBroadcast(null) during VK-to-VK loading transitions, but clears immediately when loading non-VK', () => {
    const t1 = vkTrack(1)
    const t2 = vkTrack(2)
    useSession.setState({ phase: 'ready' })
    useSettings.setState({ broadcastStatus: true })
    usePlayer.setState({ current: t1, isPlaying: true, isLoading: false })
    expect(h.broadcasts).toEqual([t1])

    // Transition to another VK track: store sets isPlaying=false, isLoading=true transiently.
    usePlayer.setState({ current: t2, isPlaying: false, isLoading: true })
    expect(h.broadcasts).toEqual([t1])

    // Once Track 2 begins playing, broadcast updates directly to Track 2 without an intervening null.
    usePlayer.setState({ current: t2, isPlaying: true, isLoading: false })
    expect(h.broadcasts).toEqual([t1, t2])

    // Switching to a loading SoundCloud track clears VK broadcast immediately.
    usePlayer.setState({ current: scTrack, isPlaying: false, isLoading: true })
    expect(h.broadcasts).toEqual([t1, t2, null])
  })
})
