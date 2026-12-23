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
    setVolume: vi.fn(),
    setPlaybackRate: vi.fn(function (this: { playbackRate: number }, r: number) {
      this.playbackRate = r
    }),
    playbackRate: 1,
    prepareCrossfade: vi.fn(),
    duration: 0,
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
    getRelated: vi.fn<(id: number) => Promise<Track[]>>(),
    getSeeded: vi.fn<(track: Track) => Promise<Track[]>>(),
    getStreamMix: vi.fn<() => Promise<Track[]>>(),
    getTrackRadio: vi.fn<(seed: string) => Promise<Track[]>>(),
    resolveYouTubeStream: vi.fn(),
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
vi.mock('../vk/api', () => ({ getByIds: h.getByIds, getStreamMix: h.getStreamMix, getTrackRecommendations: h.getSeeded }))
vi.mock('../sc/api', async (orig) => ({ ...(await orig<typeof import('../sc/api')>()), getRelatedTracks: h.getRelated }))
vi.mock('../spotify/api', () => ({ getTrackRadio: h.getTrackRadio }))
vi.mock('../youtube/api', () => ({
  extractVideoId: (t: Track) => t.youtubeId ?? null,
  resolveYouTubeStream: h.resolveYouTubeStream,
}))

const { setActivePassage } = await import('../app/repeatPassage')
const { useYtLocal } = await import('../youtube/localStore')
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
  h.engine.duration = 0
  h.engine.playing = false
  h.engine.waiting = false
  h.engine.playbackRate = 1
  h.engine.seek.mockClear()
  h.engine.setPlaybackRate.mockClear()
  h.engine.prepareCrossfade.mockClear()
  h.toast.mockClear()
  h.historySave.mockClear()
  h.historyFlush.mockClear()
  h.getByIds.mockReset().mockImplementation(async (tracks) => tracks)
  h.getRelated.mockReset().mockResolvedValue([])
  h.getSeeded.mockReset().mockResolvedValue([])
  h.getStreamMix.mockReset().mockResolvedValue([])
  h.getTrackRadio.mockReset().mockResolvedValue([])
  h.resolveYouTubeStream.mockReset().mockResolvedValue({
    videoId: 'dQw4w9WgXcQ',
    audioUrl: 'http://ytstream.localhost/yt/stream/abc',
    videoUrl: null,
    videoQuality: null,
    videoFormats: [],
    hlsUrl: null,
    durationSec: 120,
    isLive: false,
    chapters: [],
    captionTracks: [],
    related: [],
    fetchedAt: Date.now(),
  })
  useYtLocal.setState({ history: [], watchLater: [], liked: [] })
  usePlayer.setState({ queue: null, current: null, source: null, isPlaying: false, isLoading: false, repeat: 'off', shuffle: false, history: [] })
})

afterEach(() => vi.useRealTimers())

describe('player queue changes', () => {
  test('selecting an unavailable track or a stale position cannot interrupt playback', () => {
    player().playList([track(1), track(2, { playable: false }), track(3)], 0)
    const previousQueue = player().queue
    const previousLoads = h.loads.length
    for (const pos of [1, -1, 1.25, NaN, 3]) {
      player().jumpTo(pos)
      expect(player().queue).toBe(previousQueue)
      expect(player().current?.id).toBe(1)
      expect(h.loads).toHaveLength(previousLoads)
    }
  })

  test('an automatic end of track keeps a pending user request for a mix', async () => {
    const fetched = pendingTracks()
    h.getStreamMix.mockReturnValueOnce(fetched.promise)
    player().playList([track(1), track(2)], 0)
    const pending = player().playMix()
    h.fire('ended')
    expect(player().current?.id).toBe(2)
    fetched.resolve([track(3)])
    await pending
    expect(player().current?.id).toBe(3)
  })

  test('a fresh link keeps metadata on another copy in the queue', async () => {
    player().playList([track(1, { title: 'First' }), track(1, { title: 'Second', urlFetchedAt: 0 })], 1)
    await flush()
    expect(player().queue?.items.map((t) => t.title)).toEqual(['First', 'Second'])
  })

  test('listening time excludes pauses and seeks, and repeat-one counts a second play', async () => {
    const { clearStats, summarize, useListening } = await import('./stats')
    clearStats()
    const stats = () => summarize(useListening.getState().days, 7)
    const tick = (position: number) => { h.engine.position = position; h.fire('time') }
    player().playList([track(1, { duration: 4 })], 0)
    player().cycleRepeat()
    player().cycleRepeat()
    tick(1)
    player().pause()
    tick(1.25)
    player().play()
    player().seek(2)
    tick(2)
    expect(stats()).toMatchObject({ seconds: 1, plays: 0 })
    tick(3)
    tick(3.5)
    expect(stats()).toMatchObject({ seconds: 2.5, plays: 1 })
    h.fire('ended')
    tick(1)
    tick(2)
    expect(stats()).toMatchObject({ seconds: 4.5, plays: 2 })
  })

  test.each(['pause', 'toggle', 'next'] as const)('a late mix cannot undo %s', async (action) => {
    const fetched = pendingTracks()
    h.getStreamMix.mockReturnValueOnce(fetched.promise)
    player().playList([track(1), track(2)], 0)
    const pending = player().playMix()
    player()[action]()
    fetched.resolve([track(3)])
    await pending
    expect(queueKeys()).toEqual(['1_1', '1_2'])
    expect(player().current?.id).toBe(action === 'next' ? 2 : 1)
    expect(player().isPlaying).toBe(action === 'next')
  })

  test('unmute restores the previous non-zero slider value', () => {
    player().setVolume(0.37)
    player().setVolume(0)
    expect(player().muted).toBe(true)
    player().toggleMute()
    expect(player()).toMatchObject({ muted: false, volume: 0.37 })
    expect(h.engine.setVolume).toHaveBeenLastCalledWith(0.37, false)
  })

  test('the configured duration controls the actual overlap', async () => {
    const { useSettings } = await import('../lib/settings')
    const previous = useSettings.getState().crossfade
    useSettings.setState({ crossfade: 12 })
    try {
      player().playList([track(1), track(2)], 0)
      h.engine.duration = 100
      h.engine.position = 88.1
      h.fire('time')
      expect(h.engine.prepareCrossfade).toHaveBeenCalledWith(100 - 88.1)
      expect(player().current?.id).toBe(2)
    } finally {
      h.engine.duration = 0
      useSettings.setState({ crossfade: previous })
    }
  })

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

  test('restoreQueueSnapshot stays aligned to the currently playing track if playback advanced before undo', async () => {
    player().playList([track(1), track(2), track(3)], 0)
    await flush()
    const snapshot = player().queue!
    player().removeFromQueue(2)
    expect(queueKeys()).toEqual(['1_1', '1_2'])

    // Playback advances to track 2 before Undo is clicked
    player().next(true)
    await flush()
    expect(player().current?.key).toBe('1_2')

    // Restoring the snapshot brings track 3 back while keeping queue.pos on track 2
    player().restoreQueueSnapshot(snapshot)
    expect(queueKeys()).toEqual(['1_1', '1_2', '1_3'])
    const q = player().queue!
    expect(q.items[q.order[q.pos]]?.key).toBe('1_2')
  })

  test('per-track undo restores only that entry in order and preserves repeat-one', async () => {
    player().playList([track(1), track(2), track(3), track(4)], 0)
    await flush()

    const removedB = player().removeFromQueue(1)!
    const removedC = player().removeFromQueue(1)!
    expect(removedB).not.toBeNull()
    expect(removedC).not.toBeNull()
    expect(player().queue!.order.map((i) => player().queue!.items[i].key)).toEqual(['1_1', '1_4'])

    // Toggle repeat-one before undoing
    player().cycleRepeat()
    player().cycleRepeat()
    expect(player().repeat).toBe('one')

    // Undo B first: only B returns, C stays removed, repeat stays 'one'
    player().restoreRemovedTrack(removedB)
    expect(player().queue!.order.map((i) => player().queue!.items[i].key)).toEqual(['1_1', '1_2', '1_4'])
    expect(player().queue!.repeat).toBe('one')

    // Undo C next: C returns right between B and D
    player().restoreRemovedTrack(removedC)
    expect(player().queue!.order.map((i) => player().queue!.items[i].key)).toEqual(['1_1', '1_2', '1_3', '1_4'])
    expect(player().queue!.repeat).toBe('one')
  })

  test('active A–B passage repeat blocks crossfade near the end of a track', async () => {
    const { useSettings } = await import('../lib/settings')
    const previous = useSettings.getState().crossfade
    const tok = Symbol('test-passage')
    useSettings.setState({ crossfade: 3 })
    try {
      player().playList([track(1, { duration: 100 }), track(2, { duration: 100 })], 0)
      await flush()
      setActivePassage(tok, '1_1')
      h.engine.duration = 100
      h.engine.position = 97.3
      h.fire('time')
      expect(h.engine.prepareCrossfade).not.toHaveBeenCalled()
      expect(player().current?.key).toBe('1_1')
    } finally {
      setActivePassage(tok, null)
      h.engine.duration = 0
      useSettings.setState({ crossfade: previous })
    }
  })

  test('switching from YouTube at 2x to a VK track resets playbackRate to 1x', async () => {
    const ytTrack = track(10, { service: 'youtube', youtubeId: 'dQw4w9WgXcQ', key: 'yt_dQw4w9WgXcQ', duration: 120 })
    const vkTrack = track(2, { duration: 180 })
    player().playList([ytTrack, vkTrack], 0)
    await flush()
    h.engine.setPlaybackRate(2)
    expect(h.engine.playbackRate).toBe(2)

    player().next(true)
    await flush()
    expect(player().current?.key).toBe('1_2')
    expect(h.engine.playbackRate).toBe(1)
  })

  test('preserves heard progress across a reconnect so 50% play count succeeds, without looping on immediate second error', async () => {
    const { clearStats, summarize, useListening } = await import('./stats')
    clearStats()
    const stats = () => summarize(useListening.getState().days, 7)
    const tick = (position: number) => { h.engine.position = position; h.fire('time') }

    player().playList([track(1, { duration: 100 }), track(2, { duration: 100 })], 0)
    await flush()
    h.engine.duration = 100
    for (let s = 1; s <= 49; s++) tick(s)
    expect(stats().plays).toBe(0)
    expect(player().history).toHaveLength(0)

    // Mid-track reconnect at 49s
    h.fire('error')
    await flush()
    expect(player().current?.key).toBe('1_1')
    expect(h.starts.at(-1)).toBe(49)

    // Immediate error at 49.5s (before >2s of new playback) must NOT loop infinitely
    tick(49.5)
    expect(stats().plays).toBe(0)
    tick(50.2)
    expect(stats().plays).toBe(1)
    expect(player().history.map((x) => x.key)).toEqual(['1_1'])

    // Still under +2s since retry (50.2 - 49 = 1.2s): another error advances instead of infinite retry
    h.fire('error')
    await flush()
    expect(player().current?.key).toBe('1_2')
  })

  test('pre-seek position=0 tick during mid-track retry does not clear load.retried into an infinite retry loop', async () => {
    player().playList([track(1, { duration: 100 }), track(2, { duration: 100 })], 0)
    await flush()
    h.engine.duration = 100
    h.engine.position = 49
    h.fire('time')

    // Trigger reconnect at 49s
    h.fire('error')
    await flush()
    expect(player().current?.key).toBe('1_1')
    expect(h.starts.at(-1)).toBe(49)

    // Pre-seek timeupdate fires at position=0 before the seek to 49s completes
    h.engine.playing = true
    h.engine.waiting = false
    h.engine.position = 0
    h.fire('time')

    // An immediate failure must NOT retry Track 1 again
    h.fire('error')
    await flush()
    expect(player().current?.key).toBe('1_2')
  })

  test('tagged snapshotQueue ignores Undo after starting a new playlist even when sharing the same first track, and restoreRemovedTrack finds neighbors after jumping', async () => {
    player().playList([track(1), track(2), track(3)], 0)
    await flush()
    const snap = player().snapshotQueue()!
    player().clearUpNext()
    expect(queueKeys()).toEqual(['1_1'])

    // Start a brand-new playlist that happens to begin with the same track 1
    player().playList([track(1), track(9)], 0)
    await flush()
    player().restoreQueueSnapshot(snap)
    expect(queueKeys()).toEqual(['1_1', '1_9'])

    // Remove track 2 before current track 3, then jump to track 1 before clicking Undo
    player().playList([track(1), track(2), track(3)], 2)
    await flush()
    const removed2 = player().removeFromQueue(1)!
    player().jumpTo(0)
    await flush()
    player().restoreRemovedTrack(removed2)
    expect(player().queue!.order.map((i) => player().queue!.items[i].key)).toEqual(['1_1', '1_2', '1_3'])
    expect(player().queue!.pos).toBe(0)
  })

  test('listening time records real wall-clock seconds regardless of playbackRate (2x and 0.5x)', async () => {
    const { clearStats, summarize, useListening } = await import('./stats')
    clearStats()
    const stats = () => summarize(useListening.getState().days, 7)

    player().playList([track(1, { duration: 200 })], 0)
    await flush()
    h.engine.duration = 200
    h.engine.playbackRate = 2
    for (let i = 1; i <= 30; i++) {
      h.engine.position = i * 2 // 60 track seconds over 30 real seconds at 2x
      h.fire('time')
    }
    expect(stats().seconds).toBeCloseTo(30, 3)

    clearStats()
    player().playList([track(2, { duration: 200 })], 0)
    await flush()
    h.engine.duration = 200
    h.engine.playbackRate = 0.5
    for (let i = 1; i <= 30; i++) {
      h.engine.position = i * 0.5 // 15 track seconds over 30 real seconds at 0.5x
      h.fire('time')
    }
    expect(stats().seconds).toBeCloseTo(30, 3)
  })

  test('YouTube video is not added to local history until playback actually starts, and clearHistory wipes yt-history too', async () => {
    const ytTrack = track(11, { service: 'youtube', youtubeId: 'dQw4w9WgXcQ', key: 'yt_dQw4w9WgXcQ', duration: 120 })
    player().playList([ytTrack], 0, { paused: true })
    await flush()
    expect(useYtLocal.getState().history).toHaveLength(0)

    h.engine.waiting = true
    h.engine.playing = true
    h.fire('state')
    expect(useYtLocal.getState().history).toHaveLength(0)

    h.engine.waiting = false
    h.fire('loading')
    expect(useYtLocal.getState().history.map((x) => x.key)).toEqual(['yt_dQw4w9WgXcQ'])

    player().clearHistory()
    expect(useYtLocal.getState().history).toEqual([])
  })

  test('playSpotifyMix starts immediately from a prebuilt wave and rotates seeds + filters novelty on replenishment', async () => {
    const sp = (n: number, artist: string, title = `Sp ${n}`): Track => {
      const id = String(n).padStart(22, 'S')
      return track(n, {
        service: 'spotify',
        spotifyId: id,
        key: `sp_${id}`,
        artist,
        title,
        url: `spotify:track:${id}`,
        artists: [{ name: artist }],
      })
    }
    const seedA = `spotify:track:${'1'.padStart(22, 'S')}`
    const seedB = `spotify:track:${'2'.padStart(22, 'S')}`
    const seedC = `spotify:track:${'3'.padStart(22, 'S')}`

    const initial = [sp(10, 'Alpha'), sp(11, 'Beta'), sp(12, 'Gamma')]
    // User already heard "KnownBand — Heard On VK" on VK!
    usePlayer.setState({
      history: [track(900, { service: 'vk', artist: 'KnownBand', title: 'Heard On VK' })],
    })

    // First rotated seed (seedB) returns only already-heard / duplicate tracks, forcing backup seedC!
    h.getTrackRadio.mockImplementation(async (seedUri: string) => {
      if (seedUri === seedB) {
        return [
          sp(10, 'Alpha'), // duplicate in queue
          sp(20, 'KnownBand', 'Heard On VK'), // heard on VK -> filtered out!
        ]
      }
      if (seedUri === seedC) {
        return [
          sp(21, 'Fresh One'),
          sp(22, 'Fresh Two'),
          sp(23, 'Fresh Three'),
          sp(24, 'Fresh Four'),
          sp(25, 'Fresh Five'),
        ]
      }
      return []
    })

    await player().playSpotifyMix({
      tracks: initial,
      seedPool: [seedA, seedB, seedC],
      usedSeedUris: [seedA],
    })
    await vi.dynamicImportSettled()
    await flush()

    // Initial wave played immediately without re-querying seedA; replenishment rotated to seedB -> backup seedC
    expect(h.getTrackRadio).not.toHaveBeenCalledWith(seedA)
    expect(h.getTrackRadio).toHaveBeenCalledWith(seedB)
    expect(h.getTrackRadio).toHaveBeenCalledWith(seedC)
    expect(player().source).toMatchObject({
      kind: 'mix',
      service: 'spotify',
      mixMode: 'discovery',
      label: 'Бесконечный микс',
    })
    expect(player().source?.usedSeeds).toEqual([seedA, seedB, seedC])
    const keys = queueKeys() ?? []
    expect(keys).toContain(`sp_${'21'.padStart(22, 'S')}`)
    expect(keys).not.toContain(`sp_${'20'.padStart(22, 'S')}`)
  })

  test('Spotify playRadio rotates away from its initial seed to an unused queue track on replenishment and bounds usedSeeds to 60', async () => {
    const sp = (n: number, artist: string): Track => {
      const id = String(n).padStart(22, 'R')
      return track(n, {
        service: 'spotify',
        spotifyId: id,
        key: `sp_${id}`,
        artist,
        title: `Radio ${n}`,
        url: `spotify:track:${id}`,
        artists: [{ name: artist }],
      })
    }
    const seedTrack = sp(1, 'Seed Artist')
    const radioTrack = sp(2, 'Next Artist')
    const moreTrack = sp(3, 'Third Artist')

    h.getTrackRadio
      .mockResolvedValueOnce([radioTrack])
      .mockResolvedValueOnce([moreTrack])

    await player().playRadio(seedTrack)
    await vi.dynamicImportSettled()
    await flush()

    // First call was playRadio's initial seed; replenishment (triggered because < 4 upcoming) MUST rotate to radioTrack!
    expect(h.getTrackRadio.mock.calls.map((c) => c[0])).toEqual([
      `spotify:track:${seedTrack.spotifyId}`,
      `spotify:track:${radioTrack.spotifyId}`,
    ])
    expect(queueKeys()).toEqual([seedTrack.key, radioTrack.key, moreTrack.key])

    // Verify usedSeeds stays capped at 60 entries even when starting with 60 pre-used seeds
    const sixtyUsed = Array.from({ length: 60 }, (_, i) => `spotify:track:${String(500 + i).padStart(22, 'U')}`)
    const extraSeed = `spotify:track:${'999'.padStart(22, 'U')}`
    h.getTrackRadio.mockResolvedValueOnce([sp(80, 'Cap Artist 1'), sp(81, 'Cap Artist 2'), sp(82, 'Cap Artist 3'), sp(83, 'Cap Artist 4'), sp(84, 'Cap Artist 5')])
    await player().playSpotifyMix({
      tracks: [sp(70, 'Start Artist')],
      seedPool: [extraSeed],
      usedSeedUris: sixtyUsed,
    })
    await flush()
    expect(player().source?.usedSeeds?.length).toBeLessThanOrEqual(60)
    expect(player().source?.usedSeeds?.at(-1)).toBe(extraSeed)
  })

  test('Spotify replenishment recovers via backup seed if first rotated seed rejects, and playSpotifyMix loader never hijacks newer selection', async () => {
    const sp = (n: number, artist: string): Track => {
      const id = String(n).padStart(22, 'E')
      return track(n, {
        service: 'spotify',
        spotifyId: id,
        key: `sp_${id}`,
        artist,
        title: `Track ${n}`,
        url: `spotify:track:${id}`,
        artists: [{ name: artist }],
      })
    }
    const seedUsed = `spotify:track:${'1'.padStart(22, 'E')}`
    const seedBroken = `spotify:track:${'2'.padStart(22, 'E')}`
    const seedHealthy = `spotify:track:${'3'.padStart(22, 'E')}`

    h.getTrackRadio.mockImplementation(async (uri: string) => {
      if (uri === seedBroken) throw new Error('RADIO_404')
      if (uri === seedHealthy) {
        return [sp(41, 'Fresh A'), sp(42, 'Fresh B'), sp(43, 'Fresh C'), sp(44, 'Fresh D'), sp(45, 'Fresh E')]
      }
      return []
    })

    await player().playSpotifyMix({
      tracks: [sp(10, 'Init A'), sp(11, 'Init B')],
      seedPool: [seedUsed, seedBroken, seedHealthy],
      usedSeedUris: [seedUsed],
    })
    await vi.dynamicImportSettled()
    await flush()

    // Recovered via seedHealthy and marked seedBroken used so it never stalls forever
    expect(h.getTrackRadio).toHaveBeenCalledWith(seedBroken)
    expect(h.getTrackRadio).toHaveBeenCalledWith(seedHealthy)
    expect(player().source?.usedSeeds).toEqual([seedUsed, seedBroken, seedHealthy])
    expect(queueKeys()).toContain(`sp_${'41'.padStart(22, 'E')}`)

    // Anti-hijack: user picks another playlist while playSpotifyMix loader is still awaiting
    let finishMix!: (v: { tracks: Track[]; seedPool: string[]; usedSeedUris: string[] }) => void
    const pendingMix = player().playSpotifyMix(
      () => new Promise((r) => { finishMix = r }),
    )
    const userChoice = track(777, { artist: 'User Pick', title: 'Chosen Track' })
    player().playList([userChoice], 0, { source: { kind: 'list', label: 'My List' } })
    finishMix({ tracks: [sp(99, 'Late Mix')], seedPool: [], usedSeedUris: [] })
    await pendingMix
    await flush()

    expect(player().current?.key).toBe(userChoice.key)
    expect(player().source?.label).toBe('My List')
  })
})

describe('VK mix from a selected track', () => {
  test('starts with the selection, skips duplicates/unplayable tracks and never refills from the generic VK Mix', async () => {
    const seed = track(7)
    h.getSeeded.mockResolvedValueOnce([seed, track(8), track(8), track(9, { playable: false }), track(10)])
    await player().playRadio(seed)
    await flush()
    expect(h.getSeeded).toHaveBeenCalledWith(seed)
    expect(queueKeys()).toEqual([seed.key, '1_8', '1_10'])
    expect(player().source).toMatchObject({ kind: 'mix', service: 'vk', seed: seed.key })
    expect(h.getStreamMix).not.toHaveBeenCalled()
  })
  test('empty recommendations keep the current queue and notify', async () => {
    player().playList([track(33)], 0)
    await player().playRadio(track(11))
    expect(queueKeys()).toEqual(['1_33'])
    expect(h.toast).toHaveBeenCalledWith(expect.stringContaining('похож'), 'info')
  })
  test('late results cannot replace a subsequent selection', async () => {
    const slow = pendingTracks()
    h.getSeeded.mockReturnValueOnce(slow.promise)
    const result = player().playRadio(track(11))
    player().playList([track(55)], 0)
    slow.resolve([track(12)])
    await result
    expect(queueKeys()).toEqual(['1_55'])
  })
})

test('SoundCloud mix uses SoundCloud related items, including continuation, not a VK or Spotify feed', async () => {
  const scTrack = (id: number) => track(id, { service: 'sc', key: `sc_${id}` })
  const seed = scTrack(4)
  h.getRelated.mockResolvedValueOnce([scTrack(4), track(90), scTrack(8), scTrack(8), scTrack(77)])
  await player().playRadio(seed)
  await flush()
  expect(h.getRelated).toHaveBeenCalledWith(4)
  expect(queueKeys()).toEqual(['sc_4', 'sc_8', 'sc_77'])
  expect(player().source).toMatchObject({ kind: 'mix', service: 'sc', seed: seed.key })
  expect(h.getSeeded).not.toHaveBeenCalled()
  expect(h.getStreamMix).not.toHaveBeenCalled()
})
