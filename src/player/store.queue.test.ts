import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Track } from '../vk/models'

const h = vi.hoisted(() => {
  const listeners = new Map<string, () => void>()
  const fire = (event: string) => listeners.get(event)?.()
  const loads: [string, boolean][] = []
  const starts: number[] = []
  const engine = {
    on(event: string, handler: () => void) { listeners.set(event, handler) },
    load(url: string, startAt: number, autoplay: boolean) {
      loads.push([url, autoplay])
      starts.push(startAt)
      h.waveformKeysAtLoad.push(h.activeWaveformKey)
      this.playing = autoplay
      fire('state')
    },
    play() { this.playing = true; fire('state') },
    pause() { this.playing = false; fire('state') },
    stop() {
      this.pause()
      h.activeWaveformKey = null
    },
    seek: vi.fn(),
    seeking: undefined as number | undefined,
    position: 0,
    playing: false,
    waiting: false,
    getPlaybackPositionMs() { return this.position * 1000 },
  }
  return {
    engine, fire, loads, starts,
    activeWaveformKey: null as string | null,
    waveformKeysAtLoad: [] as (string | null)[],
    toast: vi.fn(),
    historySave: vi.fn(),
    historyFlush: vi.fn(),
    getByIds: vi.fn<(tracks: Track[]) => Promise<Track[]>>(),
    getStreamMix: vi.fn<() => Promise<Track[]>>(),
    getTrackRadio: vi.fn<(seed: string) => Promise<Track[]>>(),
  }
})

vi.mock('./engine', () => ({ engine: h.engine }))
vi.mock('./waveform', () => ({
  beginWaveform(key: string) { h.activeWaveformKey = key },
  captureSource() {},
  clearWaveformCapture() { h.activeWaveformKey = null },
}))
vi.mock('../app/toast', () => ({ toast: h.toast }))
vi.mock('../lib/journal', () => ({ journal() {} }))
vi.mock('../lib/persist', () => ({
  debouncedSaver: (name: string) => name === 'history'
    ? { save: h.historySave, flush: h.historyFlush }
    : { save() {}, flush() {} },
}))
vi.mock('../vk/api', () => ({ getByIds: h.getByIds, getStreamMix: h.getStreamMix }))
vi.mock('../spotify/api', () => ({ getTrackRadio: h.getTrackRadio }))

const { usePlayer, isEngineAttachedTo, livePlaybackPositionMs } = await import('./store')
const player = usePlayer.getState
const track = (id: number, patch: Partial<Track> = {}): Track => ({
  id, ownerId: 1, key: `1_${id}`, title: `Track ${id}`, artist: 'Artist', artists: [{ name: 'Artist' }],
  duration: 100, url: `https://cdn/${id}`, urlFetchedAt: Date.now(), playable: true,
  explicit: false, hasLyrics: false, liked: false, ...patch,
})
const mix = { kind: 'mix', service: 'vk' } as const
const queueKeys = () => player().queue?.items.map((t) => t.key)
const flush = () => vi.advanceTimersByTimeAsync(0)

function pendingTracks() {
  let resolve!: (tracks: Track[]) => void
  const promise = new Promise<Track[]>((done) => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => {
  vi.useFakeTimers()
  h.loads.length = 0
  h.starts.length = 0
  h.activeWaveformKey = null
  h.waveformKeysAtLoad.length = 0
  h.engine.seeking = undefined
  h.engine.position = 0
  h.engine.playing = false
  h.engine.waiting = false
  h.engine.seek.mockClear()
  h.toast.mockClear()
  h.historySave.mockClear()
  h.historyFlush.mockClear()
  h.getByIds.mockReset().mockImplementation(async (tracks) => tracks)
  h.getStreamMix.mockReset().mockResolvedValue([])
  h.getTrackRadio.mockReset().mockResolvedValue([])
  usePlayer.setState({ queue: null, current: null, source: null, isPlaying: false, isLoading: false, repeat: 'off', shuffle: false })
})

afterEach(() => vi.useRealTimers())

describe('player queue changes', () => {
  test('events from the outgoing stream cannot advance a track waiting on a fresh link', async () => {
    const fresh = pendingTracks()
    h.getByIds.mockReturnValueOnce(fresh.promise)
    player().playList([track(1), track(2, { urlFetchedAt: 0 }), track(3)], 0)
    player().next()

    h.engine.position = 100
    h.fire('time')
    h.fire('ended')
    h.fire('error')

    expect(player().current?.key).toBe('1_2')
    expect(player().position).toBe(0)
    expect(h.getByIds).toHaveBeenCalledTimes(1)
    fresh.resolve([track(2)])
    await flush()
    expect(h.loads).toEqual([['https://cdn/1', true], ['https://cdn/2', true]])
  })

  test('a seek during link resolution becomes the new stream start position', async () => {
    const fresh = pendingTracks()
    h.getByIds.mockReturnValueOnce(fresh.promise)
    player().playList([track(1, { urlFetchedAt: 0 })], 0)
    player().seek(30)

    fresh.resolve([track(1)])
    await flush()
    expect(h.starts).toEqual([30])
  })

  test('clamps seeks to the selected duration while resolving a stream', async () => {
    const fresh = pendingTracks()
    h.getByIds.mockReturnValueOnce(fresh.promise)
    player().playList([track(1, { urlFetchedAt: 0 })], 0)
    player().seek(120)
    expect(player().position).toBe(100)

    fresh.resolve([track(1)])
    await flush()
    expect(h.starts).toEqual([100])
  })

  test('a new selection of the same track has its own retry', async () => {
    const first = track(1)
    player().playList([first, track(2)], 0)
    h.fire('error')
    await flush()
    h.fire('error')
    expect(player().current?.key).toBe('1_2')

    player().jumpTo(0)
    h.fire('error')
    await flush()
    expect(player().current?.key).toBe('1_1')
    expect(h.getByIds).toHaveBeenCalledTimes(2)
  })

  test('a failed Spotify start leaves the selection available to retry', async () => {
    const first = track(1, { service: 'spotify', spotifyId: '4cOdK2wGLETKBW3PvgPWqT' })
    player().playList([first, track(2)], 0)
    h.fire('error')
    h.fire('error')

    expect(player().current?.key).toBe('1_1')
    expect(player()).toMatchObject({ isPlaying: false, isLoading: false })
    player().play()
    expect(h.loads.at(-1)).toEqual(['spotify:track:4cOdK2wGLETKBW3PvgPWqT', true])
  })

  test('a mix can replenish at the end of its playable tracks', async () => {
    h.getStreamMix.mockResolvedValueOnce([track(6)])
    const unavailable = [2, 3, 4, 5].map((id) => track(id, { playable: false }))
    player().playList([track(1), ...unavailable], 0, { source: mix })
    player().next()
    await flush()

    expect(player().current?.key).toBe('1_6')
    expect(h.getStreamMix).toHaveBeenCalledTimes(1)
  })

  test('an unavailable list leaves the current selection and its pending stream load intact', async () => {
    const fresh = pendingTracks()
    h.getByIds.mockReturnValueOnce(fresh.promise)
    const source = { kind: 'list', label: 'Current list' } as const
    player().playList([track(1, { urlFetchedAt: 0 }), track(2)], 0, { source })

    player().playList([track(3, { playable: false })], 0, { shuffle: true })
    fresh.resolve([track(1)])
    await flush()

    expect(queueKeys()).toEqual(['1_1', '1_2'])
    expect(player()).toMatchObject({ source, shuffle: false })
    expect(h.loads).toEqual([['https://cdn/1', true]])
    expect(h.toast).toHaveBeenCalledWith(expect.any(String), 'error')
  })

  test('a recommendation reply leaves a replacement mix using the same source untouched', async () => {
    const fetched = pendingTracks()
    h.getStreamMix.mockReturnValue(fetched.promise)
    player().playList([track(1)], 0, { source: mix })
    player().next()
    player().playList([track(2), track(3), track(4), track(5), track(6)], 0, { source: mix })

    fetched.resolve([track(7)])
    await flush()

    expect(queueKeys()).toEqual(['1_2', '1_3', '1_4', '1_5', '1_6'])
    expect(player().current?.key).toBe('1_2')
  })

  test('an in-flight replenishment survives advancing and deduplicates against tracks queued meanwhile', async () => {
    const fetched = pendingTracks()
    h.getStreamMix.mockReturnValue(fetched.promise)
    player().playList([track(1), track(2)], 0, { source: mix })
    player().next()
    player().addToQueue([track(3)])

    fetched.resolve([track(3), track(4), track(4)])
    await flush()

    expect(queueKeys()).toEqual(['1_1', '1_2', '1_3', '1_4'])
    expect(h.getStreamMix).toHaveBeenCalledTimes(1)
  })

  test('rapid Next presses at the end of a mix advance once when more tracks arrive', async () => {
    const fetched = pendingTracks()
    h.getStreamMix.mockReturnValue(fetched.promise)
    player().playList([track(1)], 0, { source: mix })
    player().next()
    player().next()
    player().next()

    fetched.resolve([track(2), track(3), track(4), track(5), track(6)])
    await flush()

    expect(h.loads).toEqual([['https://cdn/1', true], ['https://cdn/2', true]])
  })

  test('pausing a pending Next keeps the following track paused even if the first track ends', async () => {
    const fetched = pendingTracks()
    h.getStreamMix.mockReturnValue(fetched.promise)
    player().playList([track(1)], 0, { source: mix })
    player().next()
    player().pause()
    h.fire('ended')

    fetched.resolve([track(2), track(3), track(4), track(5), track(6)])
    await flush()

    expect(h.loads).toEqual([['https://cdn/1', true], ['https://cdn/2', false]])
    expect(player().isPlaying).toBe(false)
  })

  test('an automatic advance honors repeat-one if enabled while the request is pending', async () => {
    const fetched = pendingTracks()
    h.getStreamMix.mockReturnValue(fetched.promise)
    player().playList([track(1)], 0, { source: mix })
    h.fire('ended')
    player().cycleRepeat()
    player().cycleRepeat()

    fetched.resolve([track(2)])
    await flush()

    expect(player().current?.key).toBe('1_1')
    expect(queueKeys()).toEqual(['1_1', '1_2'])
    expect(h.engine.seek).toHaveBeenCalledWith(0)
  })

  test.each(['VK Mix', 'Spotify Radio'])('a later list selection supersedes %s still loading', async (selection) => {
    const fetched = pendingTracks()
    h.getStreamMix.mockReturnValueOnce(fetched.promise)
    h.getTrackRadio.mockReturnValueOnce(fetched.promise)
    const started = selection === 'Spotify Radio'
      ? player().playRadio(track(1, { service: 'spotify', spotifyId: 'seed' }))
      : player().playMix()
    await vi.dynamicImportSettled()
    player().playList([track(2)], 0)

    fetched.resolve([track(3)])
    await started

    expect(queueKeys()).toEqual(['1_2'])
    expect(h.loads).toEqual([['https://cdn/2', true]])
  })

  test('a later explicit queue selection supersedes a mix still loading', async () => {
    const fetched = pendingTracks()
    h.getStreamMix.mockReturnValueOnce(fetched.promise)
    player().playList([track(1), track(2)], 0)
    const started = player().playMix()
    player().jumpTo(1)

    fetched.resolve([track(3)])
    await started

    expect(queueKeys()).toEqual(['1_1', '1_2'])
    expect(player().current?.key).toBe('1_2')
  })

  test('toggle resumes an unexpected pause when the UI shows the play button', () => {
    player().playList([track(1)], 0)
    h.engine.pause()
    expect(player().isPlaying).toBe(false)

    player().toggle()
    expect(player().isPlaying).toBe(true)
  })

  test('a paused VK track that stalled retries at its latest position after one timeout', async () => {
    player().playList([track(1), track(2)], 0)
    h.fire('loading')
    h.engine.position = 36
    h.engine.waiting = true
    h.fire('loading')
    player().pause()
    await vi.advanceTimersByTimeAsync(25_000)
    expect(h.getByIds).not.toHaveBeenCalled()

    player().play()
    await vi.advanceTimersByTimeAsync(25_000)
    expect(h.getByIds).toHaveBeenCalledOnce()
    expect(h.starts).toEqual([0, 36])
    expect(player().current?.key).toBe('1_1')
  })

  test('an expired VK session keeps the same selection available to retry after login', async () => {
    h.getByIds.mockRejectedValueOnce({ kind: 'auth', message: 'Expired' })
    player().playList([track(1, { urlFetchedAt: 0 }), track(2)], 0)
    await flush()

    expect(player().current?.key).toBe('1_1')
    expect(player().isLoading).toBe(false)
    expect(h.loads).toEqual([])
    expect(h.toast).toHaveBeenCalledExactlyOnceWith('Сессия VK закончилась — войдите снова', 'error')
  })

  test('clearing history replaces the pending disk save and keeps the active track from reappearing', () => {
    player().playList([track(10, { duration: 2 })], 0)
    h.engine.position = 1
    h.fire('time')
    expect(h.historySave).toHaveBeenLastCalledWith([player().current])

    player().clearHistory()
    h.engine.position = 1.5
    h.fire('time')
    expect(player().history).toEqual([])
    expect(h.historySave).toHaveBeenLastCalledWith([])
    expect(h.historyFlush).toHaveBeenCalledOnce()
  })

  test('removing the last track from the queue sets queue to null and subsequent addToQueue starts playback', async () => {
    player().playList([track(1)], 0)
    await flush()
    player().removeFromQueue(0)
    await flush()
    expect(player().queue).toBeNull()
    expect(player().current).toBeNull()

    player().addToQueue([track(2)])
    await flush()
    expect(player().current?.key).toBe('1_2')
    expect(h.loads.at(-1)).toEqual(['https://cdn/2', true])
  })

  test('a retry where vk.getByIds rejects advances to the next track instead of reloading the expired url', async () => {
    player().playList([track(1), track(2)], 0)
    await flush()
    expect(h.loads).toEqual([['https://cdn/1', true]])

    h.getByIds.mockRejectedValueOnce(new Error('network'))
    h.fire('error')
    await flush()

    expect(player().current?.key).toBe('1_2')
    expect(h.loads).toEqual([['https://cdn/1', true], ['https://cdn/2', true]])
  })

  test('resets retried flag after stable playback (>2s) so a later expired-link error can retry again', async () => {
    player().playList([track(1), track(2)], 0)
    await flush()

    // First error triggers retry #1
    h.fire('error')
    await flush()
    expect(player().current?.key).toBe('1_1')
    expect(h.getByIds).toHaveBeenCalledTimes(1)

    // Track plays stably past 2s
    h.engine.playing = true
    h.engine.position = 5
    h.fire('time')

    // Later error (e.g. after long pause) retries again instead of skipping immediately
    h.fire('error')
    await flush()
    expect(player().current?.key).toBe('1_1')
    expect(h.getByIds).toHaveBeenCalledTimes(2)
  })

  test('seekBy advances position even when duration is 0', async () => {
    player().playList([track(1, { duration: 0 })], 0)
    await flush()
    h.engine.position = 5
    player().seekBy(10)
    expect(player().position).toBe(15)
  })

  test('playList wraps around to earlier playable tracks when clicked trailing track is unplayable under repeat off', async () => {
    player().playList([track(1), track(2, { playable: false })], 1)
    await flush()
    expect(player().current?.key).toBe('1_1')
    expect(player().repeat).toBe('off')
    expect(h.loads).toEqual([['https://cdn/1', true]])
  })

  test('livePlaybackPositionMs returns 0 for a newly selected track until engine attaches, never leaking previous track position', async () => {
    const staleTrack2 = track(2, { url: '', urlFetchedAt: 0 })
    const pending = pendingTracks()
    h.getByIds.mockReturnValueOnce(pending.promise)

    player().playList([track(1), staleTrack2], 0)
    await flush()
    h.engine.position = 92
    expect(isEngineAttachedTo('1_1')).toBe(true)
    expect(livePlaybackPositionMs('1_1')).toBe(92_000)

    // Switch to Track 2 while its fresh URL lookup is still pending (engine still holds Track 1 at 92s)
    player().next(true)
    expect(player().current?.key).toBe('1_2')
    expect(isEngineAttachedTo('1_2')).toBe(false)
    expect(livePlaybackPositionMs('1_2')).toBe(0)

    // Once URL resolves and engine attaches to Track 2, livePlaybackPositionMs follows engine cleanly
    h.engine.position = 0.4
    pending.resolve([track(2)])
    await flush()
    expect(isEngineAttachedTo('1_2')).toBe(true)
    expect(livePlaybackPositionMs('1_2')).toBe(400)
  })

  test('keeps waveform capture alive across engine.stop() when refreshing a stale VK stream URL', async () => {
    const staleTrack = track(7, { url: '', urlFetchedAt: 0 })
    h.getByIds.mockResolvedValueOnce([track(7, { url: 'https://cdn/fresh7.m3u8', urlFetchedAt: Date.now() })])

    player().playList([staleTrack], 0)
    await flush()

    expect(h.loads).toEqual([['https://cdn/fresh7.m3u8', true]])
    expect(h.waveformKeysAtLoad).toEqual(['1_7'])
    expect(h.activeWaveformKey).toBe('1_7')
  })
})
