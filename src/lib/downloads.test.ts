import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Track } from '../vk/models'

const h = vi.hoisted(() => ({
  tauri: true,
  invokeMock: vi.fn(),
  getByIdsMock: vi.fn(),
  toastMock: vi.fn(),
}))

vi.mock('./tauri', () => ({
  isTauri: () => h.tauri,
  invoke: (cmd: string, args?: Record<string, unknown>) => h.invokeMock(cmd, args),
}))

vi.mock('@tauri-apps/api/core', () => {
  class MockChannel<T> {
    onmessage: ((msg: T) => void) | null = null
  }
  return {
    Channel: MockChannel,
    invoke: (cmd: string, args?: Record<string, unknown>) => h.invokeMock(cmd, args),
  }
})

vi.mock('../vk/api', async (orig) => {
  const actual = await orig<typeof import('../vk/api')>()
  return {
    ...actual,
    getByIds: (...args: unknown[]) => h.getByIdsMock(...args),
  }
})

vi.mock('../app/toast', () => ({
  toast: (...args: unknown[]) => h.toastMock(...args),
}))

const { useSheet } = await import('../app/sheetStore')
const { useSettings } = await import('./settings')
const {
  _resetDownloadsForTest,
  CANCELLED_ERROR,
  cancelAllDownloads,
  cancelDownload,
  cancelQueued,
  confirmAndDownloadTracks,
  deleteLocalDownload,
  downloadTrack,
  downloadTracks,
  findDownloadedPath,
  isTrackDownloadable,
  isTrackDownloaded,
  isTrackDownloading,
  normalizeTrackStem,
  refreshLocalDownloads,
  resolveLocalStreamUrl,
  sanitizeDownloadError,
  useDownloads,
} = await import('./downloads')

function mkTrack(over: Partial<Track> = {}): Track {
  const id = over.id ?? 101
  const ownerId = over.ownerId ?? 5
  const service = over.service
  return {
    service,
    id,
    ownerId,
    key: over.key ?? (service === 'sc' ? `sc_${id}` : `${ownerId}_${id}`),
    artist: over.artist ?? 'Кино',
    title: over.title ?? 'Группа крови',
    duration: 240,
    url: 'url' in over ? over.url : 'https://cs1-2v4.vkuseraudio.net/s/v1/ac/fresh/index.m3u8',
    urlFetchedAt: over.urlFetchedAt ?? Date.now(),
    explicit: false,
    artists: [{ name: over.artist ?? 'Кино' }],
    playable: over.playable ?? true,
    hasLyrics: false,
    liked: false,
    ...over,
  }
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await new Promise((r) => setTimeout(r, 0))
  }
}

beforeEach(() => {
  h.tauri = true
  h.invokeMock.mockReset()
  h.getByIdsMock.mockReset()
  h.toastMock.mockReset()
  _resetDownloadsForTest()
  useSheet.setState({ sheet: null, seq: 0 })
  useSettings.setState({ ...useSettings.getInitialState(), downloadDir: '' }, true)
})

afterEach(() => {
  _resetDownloadsForTest()
})

describe('isTrackDownloadable', () => {
  test('allows only playable VK and SoundCloud tracks and rejects Spotify, YouTube and unplayable tracks', () => {
    expect(isTrackDownloadable(mkTrack({ service: undefined, playable: true }))).toBe(true)
    expect(isTrackDownloadable(mkTrack({ service: 'vk', playable: true }))).toBe(true)
    expect(isTrackDownloadable(mkTrack({ service: 'sc', playable: true }))).toBe(true)

    expect(isTrackDownloadable(mkTrack({ service: 'vk', playable: false }))).toBe(false)
    expect(isTrackDownloadable(mkTrack({ service: 'sc', playable: false }))).toBe(false)
    expect(isTrackDownloadable(mkTrack({ service: 'spotify', spotifyId: '4cOdK2wGLETKBW3PvgPWqT', playable: true }))).toBe(false)
    expect(isTrackDownloadable(mkTrack({ service: 'youtube', youtubeId: 'dQw4w9WgXcQ', playable: true }))).toBe(false)
  })
})

describe('download queue, concurrency and deduplication', () => {
  test('enforces max 2 concurrent downloads in FIFO order, updates progress, and summarizes batch completion', async () => {
    const slots: Array<{
      req: Record<string, unknown>
      onProgress: { onmessage: ((p: { done: number; total: number; percent: number }) => void) | null }
      gate: Deferred<{ path: string; fileName: string; bytes: number; format: string }>
    }> = []

    h.invokeMock.mockImplementation((cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'download_track') {
        const gate = deferred<{ path: string; fileName: string; bytes: number; format: string }>()
        slots.push({
          req: args.req as Record<string, unknown>,
          onProgress: args.onProgress as { onmessage: ((p: { done: number; total: number; percent: number }) => void) | null },
          gate,
        })
        return gate.promise
      }
      return Promise.resolve()
    })

    const tracks = [
      mkTrack({ id: 1, key: '5_1', title: 'One' }),
      mkTrack({ id: 2, key: '5_2', title: 'Two' }),
      mkTrack({ id: 3, key: '5_3', title: 'Three' }),
      mkTrack({ id: 4, key: '5_4', title: 'Four' }),
      // Must be filtered out
      mkTrack({ id: 5, key: 'sp_5', service: 'spotify', playable: true }),
      mkTrack({ id: 6, key: 'yt_6', service: 'youtube', playable: true }),
      mkTrack({ id: 7, key: '5_7', playable: false }),
      // Duplicate of #1
      mkTrack({ id: 1, key: '5_1', title: 'One' }),
    ]

    const queuedCount = downloadTracks(tracks, 'Любимое')
    expect(queuedCount).toBe(4)

    await flushMicrotasks()
    expect(slots).toHaveLength(2)
    expect(slots.map((s) => s.req.title)).toEqual(['One', 'Two'])

    // Emit progress update on first active download
    slots[0].onProgress.onmessage?.({ done: 5, total: 10, percent: 50 })
    expect(useDownloads.getState().items.find((i) => i.trackKey === '5_1')?.percent).toBe(50)

    // Finish #1 -> #3 starts immediately
    slots[0].gate.resolve({ path: 'C:\\Music\\Alcyrel\\One.mp3', fileName: 'One.mp3', bytes: 1024, format: 'mp3' })
    await flushMicrotasks()
    expect(slots).toHaveLength(3)
    expect(slots[2].req.title).toBe('Three')

    // Finish #2 -> #4 starts immediately
    slots[1].gate.resolve({ path: 'C:\\Music\\Alcyrel\\Two.mp3', fileName: 'Two.mp3', bytes: 1024, format: 'mp3' })
    await flushMicrotasks()
    expect(slots).toHaveLength(4)
    expect(slots[3].req.title).toBe('Four')

    // Finish #3 and #4 -> batch summary toast with "Открыть папку"
    slots[2].gate.resolve({ path: 'C:\\Music\\Alcyrel\\Three.mp3', fileName: 'Three.mp3', bytes: 1024, format: 'mp3' })
    slots[3].gate.resolve({ path: 'C:\\Music\\Alcyrel\\Four.mp3', fileName: 'Four.mp3', bytes: 1024, format: 'mp3' })
    await flushMicrotasks()

    expect(useDownloads.getState().batch).toMatchObject({
      label: 'Любимое',
      total: 4,
      done: 4,
      failed: 0,
      finished: true,
    })
    expect(h.toastMock).toHaveBeenCalledTimes(1)
    expect(h.toastMock).toHaveBeenCalledWith(
      'Сохранено треков: 4 («Любимое»)',
      'added',
      expect.objectContaining({ label: 'Открыть папку' }),
    )
  })

  test('deduplicates repeated downloadTrack calls for the same active track', async () => {
    const gate = deferred<{ path: string; fileName: string; bytes: number; format: string }>()
    h.invokeMock.mockReturnValue(gate.promise)

    const t = mkTrack({ id: 55, key: '5_55', title: 'Repeat' })
    expect(downloadTrack(t)).toBe(true)
    expect(isTrackDownloading('5_55')).toBe(true)
    expect(downloadTrack(t)).toBe(false)

    await flushMicrotasks()
    expect(h.invokeMock).toHaveBeenCalledTimes(1)

    gate.resolve({ path: 'C:\\Music\\Alcyrel\\Repeat.mp3', fileName: 'Repeat.mp3', bytes: 100, format: 'mp3' })
    await flushMicrotasks()
    expect(isTrackDownloading('5_55')).toBe(false)
  })

  test('cancelQueued removes pending queued items without breaking active downloads', async () => {
    const gates: Deferred<{ path: string; fileName: string; bytes: number; format: string }>[] = []
    h.invokeMock.mockImplementation((cmd: string) => {
      if (cmd !== 'download_track') return Promise.resolve([])
      const g = deferred<{ path: string; fileName: string; bytes: number; format: string }>()
      gates.push(g)
      return g.promise
    })

    downloadTracks(
      [
        mkTrack({ id: 1, key: '5_1', title: 'A' }),
        mkTrack({ id: 2, key: '5_2', title: 'B' }),
        mkTrack({ id: 3, key: '5_3', title: 'C' }),
      ],
      'Mix',
    )
    await flushMicrotasks()
    expect(gates).toHaveLength(2)

    cancelQueued()
    expect(useDownloads.getState().items.filter((i) => i.status === 'queued')).toHaveLength(0)

    gates[0].resolve({ path: 'C:\\a.mp3', fileName: 'a.mp3', bytes: 10, format: 'mp3' })
    gates[1].resolve({ path: 'C:\\b.mp3', fileName: 'b.mp3', bytes: 10, format: 'mp3' })
    await flushMicrotasks()
    expect(gates).toHaveLength(2)
  })
})

describe('VK URL refresh, SoundCloud payload, toast reveal and error handling', () => {
  test('refreshes stale or missing VK URLs via vk.getByIds before downloading', async () => {
    const staleTrack = mkTrack({
      id: 77,
      key: '5_77',
      title: 'Stale',
      url: 'https://cs1-2v4.vkuseraudio.net/old/index.m3u8',
      urlFetchedAt: Date.now() - 12 * 60_000,
    })
    const freshUrl = 'https://cs1-2v4.vkuseraudio.net/fresh/index.m3u8'
    h.getByIdsMock.mockResolvedValue([mkTrack({ id: 77, key: '5_77', url: freshUrl, urlFetchedAt: Date.now() })])
    h.invokeMock.mockResolvedValue({
      path: 'C:\\Music\\Alcyrel\\Кино - Stale.mp3',
      fileName: 'Кино - Stale.mp3',
      bytes: 5000,
      format: 'mp3',
    })

    useSettings.setState({ downloadDir: 'D:\\Audio' })
    downloadTrack(staleTrack)
    await flushMicrotasks()

    expect(h.getByIdsMock).toHaveBeenCalledWith([staleTrack])
    expect(h.invokeMock).toHaveBeenCalledWith(
      'download_track',
      expect.objectContaining({
        req: expect.objectContaining({
          service: 'vk',
          streamUrl: freshUrl,
          targetDir: 'D:\\Audio',
        }),
      }),
    )

    // Single-track completion toast includes "Показать" which invokes download_reveal
    expect(h.toastMock).toHaveBeenCalledWith(
      'Сохранено: «Stale»',
      'added',
      expect.objectContaining({ label: 'Показать' }),
    )
    const action = h.toastMock.mock.calls[0][2] as { label: string; run: () => void }
    action.run()
    await flushMicrotasks()
    expect(h.invokeMock).toHaveBeenLastCalledWith('download_reveal', {
      path: 'C:\\Music\\Alcyrel\\Кино - Stale.mp3',
      configuredDir: 'D:\\Audio',
    })
  })

  test('downloads SoundCloud track by trackId without trusting streamUrl or calling VK API', async () => {
    const scTrack = mkTrack({
      service: 'sc',
      id: 9901,
      key: 'sc_9901',
      title: 'SC Song',
      url: undefined,
      urlFetchedAt: 0,
    })
    h.invokeMock.mockResolvedValue({
      path: 'C:\\Music\\Alcyrel\\Кино - SC Song.mp3',
      fileName: 'Кино - SC Song.mp3',
      bytes: 3210,
      format: 'mp3',
    })

    downloadTrack(scTrack)
    await flushMicrotasks()

    expect(h.getByIdsMock).not.toHaveBeenCalled()
    expect(h.invokeMock).toHaveBeenCalledWith(
      'download_track',
      expect.objectContaining({
        req: expect.objectContaining({
          service: 'sc',
          trackId: 9901,
          streamUrl: undefined,
        }),
      }),
    )
  })

  test('sanitizes download errors so URLs and tokens never leak into toasts', async () => {
    expect(
      sanitizeDownloadError('Ошибка https://cs1.vkuseraudio.net/x?access_token=secret123&a=1 client_id=abc'),
    ).toBe('Ошибка')

    h.invokeMock.mockRejectedValue('Этот трек SoundCloud защищён DRM и недоступен для скачивания')
    downloadTrack(mkTrack({ service: 'sc', id: 1234, key: 'sc_1234', title: 'DRM Track' }))
    await flushMicrotasks()

    expect(h.toastMock).toHaveBeenCalledWith(
      'Этот трек SoundCloud защищён DRM и недоступен для скачивания',
      'error',
    )
    expect(useDownloads.getState().items[0].status).toBe('error')
  })

  test('retries once with a fresh VK URL when a cached URL fails', async () => {
    const track = mkTrack({
      id: 88,
      key: '5_88',
      title: 'ExpiredEarly',
      url: 'https://cs1-2v4.vkuseraudio.net/expired/index.m3u8',
      urlFetchedAt: Date.now(),
    })
    const freshUrl = 'https://cs1-2v4.vkuseraudio.net/refreshed/index.m3u8'
    h.getByIdsMock.mockResolvedValue([mkTrack({ id: 88, key: '5_88', url: freshUrl, urlFetchedAt: Date.now() })])
    h.invokeMock
      .mockRejectedValueOnce('Сервер вернул ошибку HTTP 403')
      .mockResolvedValueOnce({
        path: 'C:\\Music\\Alcyrel\\Кино - ExpiredEarly.mp3',
        fileName: 'Кино - ExpiredEarly.mp3',
        bytes: 4096,
        format: 'mp3',
      })

    downloadTrack(track)
    await flushMicrotasks()

    expect(h.getByIdsMock).toHaveBeenCalledWith([track])
    expect(h.invokeMock.mock.calls.filter(([cmd]) => cmd === 'download_track')).toHaveLength(2)
    expect(useDownloads.getState().items[0].status).toBe('done')
  })

  test('merges a second playlist batch into an active batch without losing progress', async () => {
    const gates: Deferred<{ path: string; fileName: string; bytes: number; format: string }>[] = []
    h.invokeMock.mockImplementation((cmd: string) => {
      if (cmd !== 'download_track') return Promise.resolve([])
      const g = deferred<{ path: string; fileName: string; bytes: number; format: string }>()
      gates.push(g)
      return g.promise
    })

    downloadTracks(
      [mkTrack({ id: 1, key: '5_1', title: 'A1' }), mkTrack({ id: 2, key: '5_2', title: 'A2' })],
      'Первый',
    )
    downloadTracks(
      [mkTrack({ id: 3, key: '5_3', title: 'B1' }), mkTrack({ id: 4, key: '5_4', title: 'B2' })],
      'Второй',
    )

    expect(useDownloads.getState().batch).toMatchObject({
      label: 'Очередь загрузок',
      total: 4,
      done: 0,
      finished: false,
    })

    await flushMicrotasks()
    gates[0].resolve({ path: 'C:\\1.mp3', fileName: '1.mp3', bytes: 1, format: 'mp3' })
    gates[1].resolve({ path: 'C:\\2.mp3', fileName: '2.mp3', bytes: 1, format: 'mp3' })
    await flushMicrotasks()
    gates[2].resolve({ path: 'C:\\3.mp3', fileName: '3.mp3', bytes: 1, format: 'mp3' })
    gates[3].resolve({ path: 'C:\\4.mp3', fileName: '4.mp3', bytes: 1, format: 'mp3' })
    await flushMicrotasks()

    expect(useDownloads.getState().batch).toMatchObject({ total: 4, done: 4, finished: true })
    expect(h.toastMock).toHaveBeenCalledTimes(1)
    expect(h.toastMock).toHaveBeenCalledWith(
      'Сохранено треков: 4 («Очередь загрузок»)',
      'added',
      expect.objectContaining({ label: 'Открыть папку' }),
    )
  })
})

describe('active download cancellation', () => {
  test('cancelDownload removes queued items and cancels active downloads without error toast', async () => {
    const slots: Array<{
      id: string
      gate: Deferred<{ path: string; fileName: string; bytes: number; format: string }>
    }> = []

    h.invokeMock.mockImplementation((cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'download_track') {
        const req = args.req as { downloadId?: string }
        const gate = deferred<{ path: string; fileName: string; bytes: number; format: string }>()
        slots.push({ id: req.downloadId ?? '', gate })
        return gate.promise
      }
      if (cmd === 'download_cancel') return Promise.resolve(1)
      if (cmd === 'download_list_local') return Promise.resolve([])
      return Promise.resolve()
    })

    downloadTracks(
      [
        mkTrack({ id: 1, key: '5_1', title: 'First' }),
        mkTrack({ id: 2, key: '5_2', title: 'Second' }),
        mkTrack({ id: 3, key: '5_3', title: 'Third' }),
      ],
      'Mix',
    )
    await flushMicrotasks()
    expect(slots).toHaveLength(2)

    // Cancel queued item #3
    const queuedItem = useDownloads.getState().items.find((i) => i.status === 'queued')!
    cancelDownload(queuedItem.id)
    expect(useDownloads.getState().items.find((i) => i.id === queuedItem.id)).toBeUndefined()
    expect(useDownloads.getState().batch?.total).toBe(2)

    // Cancel active downloading item #1
    const firstId = slots[0].id
    cancelDownload(firstId)
    expect(h.invokeMock).toHaveBeenCalledWith('download_cancel', { downloadId: firstId })
    expect(useDownloads.getState().items.find((i) => i.id === firstId)).toBeUndefined()
    expect(useDownloads.getState().batch?.total).toBe(1)

    // Rust rejects with CANCELLED_ERROR -> no error toast, no retry
    slots[0].gate.reject(CANCELLED_ERROR)
    await flushMicrotasks()
    expect(h.toastMock).not.toHaveBeenCalled()

    // Remaining track #2 completes normally
    slots[1].gate.resolve({ path: 'C:\\Music\\Second.mp3', fileName: 'Second.mp3', bytes: 100, format: 'mp3' })
    await flushMicrotasks()
    expect(useDownloads.getState().batch).toMatchObject({ total: 1, done: 1, failed: 0, finished: true })
  })

  test('cancelAllDownloads clears queued items and invokes global download_cancel', async () => {
    const gates: Deferred<{ path: string; fileName: string; bytes: number; format: string }>[] = []
    h.invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'download_track') {
        const g = deferred<{ path: string; fileName: string; bytes: number; format: string }>()
        gates.push(g)
        return g.promise
      }
      if (cmd === 'download_cancel') return Promise.resolve(2)
      return Promise.resolve([])
    })

    downloadTracks(
      [
        mkTrack({ id: 1, key: '5_1', title: 'A' }),
        mkTrack({ id: 2, key: '5_2', title: 'B' }),
        mkTrack({ id: 3, key: '5_3', title: 'C' }),
      ],
      'All',
    )
    await flushMicrotasks()

    cancelAllDownloads()
    expect(h.invokeMock).toHaveBeenCalledWith('download_cancel', { downloadId: null })
    expect(useDownloads.getState().items).toHaveLength(0)
    expect(useDownloads.getState().batch).toBeNull()

    gates[0].reject(CANCELLED_ERROR)
    gates[1].reject(CANCELLED_ERROR)
    await flushMicrotasks()
    expect(h.toastMock).not.toHaveBeenCalled()
  })
})

describe('local downloads store, lookup and delete', () => {
  test('refreshLocalDownloads maps LocalTrackInfo to Track, populates downloadedStems, and resolves streams', async () => {
    useSettings.setState({ downloadDir: 'D:\\Music\\Alcyrel' })
    h.invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'download_list_local') {
        return Promise.resolve([
          {
            id: '0123456789abcdef',
            path: 'D:\\Music\\Alcyrel\\Кино - Группа крови.mp3',
            fileName: 'Кино - Группа крови.mp3',
            artist: 'Кино',
            title: 'Группа крови',
            album: 'Группа крови',
            duration: 285,
            format: 'mp3',
            bytes: 4_500_000,
            modifiedAt: 1700000000000,
            coverUrl: 'http://ytstream.localhost/local/cover/aaaa',
          },
          {
            id: 'fedcba9876543210',
            path: 'D:\\Music\\Alcyrel\\Solo Demo.flac',
            fileName: 'Solo Demo.flac',
            artist: '',
            title: 'Solo Demo',
            album: null,
            duration: 120,
            format: 'flac',
            bytes: 12_000_000,
            modifiedAt: 1690000000000,
            coverUrl: null,
          },
        ])
      }
      if (cmd === 'download_local_stream') {
        return Promise.resolve('http://ytstream.localhost/local/stream/bbbb')
      }
      return Promise.resolve()
    })

    const list = await refreshLocalDownloads()
    expect(h.invokeMock).toHaveBeenCalledWith('download_list_local', { configuredDir: 'D:\\Music\\Alcyrel' })
    expect(list).toHaveLength(2)
    expect(list[0]).toMatchObject({
      key: 'local_0123456789abcdef',
      ownerId: 0,
      artist: 'Кино',
      title: 'Группа крови',
      duration: 285,
      album: { id: 0, ownerId: 0, title: 'Группа крови' },
      cover: {
        s: 'http://ytstream.localhost/local/cover/aaaa',
        m: 'http://ytstream.localhost/local/cover/aaaa',
        l: 'http://ytstream.localhost/local/cover/aaaa',
      },
      playable: true,
      localPath: 'D:\\Music\\Alcyrel\\Кино - Группа крови.mp3',
      localBytes: 4_500_000,
      localFormat: 'mp3',
    })
    expect(list[1].artist).toBe('Неизвестный исполнитель')
    expect(list[1].artists).toEqual([])

    expect(normalizeTrackStem('  Кино! ', 'Группа   крови...')).toBe('кино - группа крови')
    expect(findDownloadedPath({ artist: 'КИНО', title: 'Группа крови!' })).toBe(
      'D:\\Music\\Alcyrel\\Кино - Группа крови.mp3',
    )
    expect(isTrackDownloaded({ artist: 'Кино', title: 'Группа крови' })).toBe(true)
    expect(findDownloadedPath({ artist: 'Неизвестный исполнитель', title: 'Solo Demo' })).toBe(
      'D:\\Music\\Alcyrel\\Solo Demo.flac',
    )
    expect(findDownloadedPath({ artist: 'Any', title: 'Solo Demo' })).toBeNull()
    expect(isTrackDownloaded({ artist: 'Other', title: 'Missing' })).toBe(false)

    const streamUrl = await resolveLocalStreamUrl('D:\\Music\\Alcyrel\\Кино - Группа крови.mp3')
    expect(streamUrl).toBe('http://ytstream.localhost/local/stream/bbbb')
    expect(h.invokeMock).toHaveBeenCalledWith('download_local_stream', {
      path: 'D:\\Music\\Alcyrel\\Кино - Группа крови.mp3',
      configuredDir: 'D:\\Music\\Alcyrel',
    })
  })

  test('deleteLocalDownload invokes command, removes track from state and stems, and shows toast', async () => {
    h.invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'download_list_local') {
        return Promise.resolve([
          {
            id: 'aaaaaaaaaaaaaaaa',
            path: 'C:\\Music\\Alcyrel\\Кино - Звезда.mp3',
            fileName: 'Кино - Звезда.mp3',
            artist: 'Кино',
            title: 'Звезда',
            album: null,
            duration: 210,
            format: 'mp3',
            bytes: 3_000_000,
            modifiedAt: 1700000000000,
            coverUrl: null,
          },
        ])
      }
      return Promise.resolve()
    })

    await refreshLocalDownloads()
    expect(isTrackDownloaded({ artist: 'Кино', title: 'Звезда' })).toBe(true)

    const ok = await deleteLocalDownload('C:\\Music\\Alcyrel\\Кино - Звезда.mp3')
    expect(ok).toBe(true)
    expect(h.invokeMock).toHaveBeenCalledWith('download_delete_local', {
      path: 'C:\\Music\\Alcyrel\\Кино - Звезда.mp3',
      configuredDir: null,
    })
    expect(useDownloads.getState().localTracks).toHaveLength(0)
    expect(isTrackDownloaded({ artist: 'Кино', title: 'Звезда' })).toBe(false)
    expect(h.toastMock).toHaveBeenCalledWith('Файл удалён', 'removed')
  })

  test('artist-less local file does not falsely match tracks with a different real artist', async () => {
    h.invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'download_list_local') {
        return Promise.resolve([
          {
            id: 'aaaa1111bbbb2222',
            path: 'C:\\Music\\Alcyrel\\Intro.mp3',
            fileName: 'Intro.mp3',
            artist: '',
            title: 'Intro',
            album: null,
            duration: 60,
            format: 'mp3',
            bytes: 1_000_000,
            modifiedAt: 1_700_000_000_000,
            coverUrl: null,
          },
        ])
      }
      return Promise.resolve()
    })

    await refreshLocalDownloads()
    expect(findDownloadedPath({ artist: '', title: 'Intro' })).toBe('C:\\Music\\Alcyrel\\Intro.mp3')
    expect(findDownloadedPath({ artist: 'The xx', title: 'Intro' })).toBeNull()
  })
})

describe('confirmAndDownloadTracks', () => {
  test('starts immediately when eligible VK/SC tracks <= 30 and ignores Spotify/YouTube', async () => {
    const gates: Deferred<{ path: string; fileName: string; bytes: number; format: string }>[] = []
    h.invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'download_track') {
        const g = deferred<{ path: string; fileName: string; bytes: number; format: string }>()
        gates.push(g)
        return g.promise
      }
      return Promise.resolve([])
    })

    const tracks = [
      ...Array.from({ length: 5 }, (_, i) => mkTrack({ id: i + 1, key: `5_${i + 1}`, title: `T${i + 1}` })),
      mkTrack({ id: 99, key: 'sp_99', service: 'spotify', playable: true }),
      mkTrack({ id: 100, key: 'yt_100', service: 'youtube', playable: true }),
    ]

    confirmAndDownloadTracks(tracks, 'Моя музыка')
    expect(useSheet.getState().sheet).toBeNull()
    expect(useDownloads.getState().items).toHaveLength(5)
  })

  test('opens confirm sheet when eligible VK/SC tracks > 30 and downloads on confirm', async () => {
    h.invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'download_track') {
        return deferred<{ path: string; fileName: string; bytes: number; format: string }>().promise
      }
      return Promise.resolve([])
    })

    const tracks = Array.from({ length: 35 }, (_, i) =>
      mkTrack({ id: i + 1, key: `sc_${i + 1}`, service: 'sc', title: `SC ${i + 1}` }),
    )

    confirmAndDownloadTracks(tracks, 'Лайки SoundCloud')
    const sheet = useSheet.getState().sheet
    expect(sheet?.kind).toBe('confirm')
    expect(useDownloads.getState().items).toHaveLength(0)

    if (sheet?.kind === 'confirm') {
      expect(sheet.title).toBe('Скачать треки?')
      expect(sheet.message).toContain('35')
      expect(sheet.message).toContain('Лайки SoundCloud')
      sheet.onConfirm()
    }
    expect(useDownloads.getState().items).toHaveLength(35)
    expect(useDownloads.getState().batch?.total).toBe(35)
  })
})
