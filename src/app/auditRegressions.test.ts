import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const invokeMock = vi.hoisted(() => vi.fn())
const tauriState = vi.hoisted(() => ({ active: false }))

vi.mock('../lib/tauri', async (orig) => {
  const actual = await orig<typeof import('../lib/tauri')>()
  return {
    ...actual,
    isTauri: () => tauriState.active,
    invoke: invokeMock,
  }
})
vi.mock('../player/engine', () => ({ engine: {} }))
vi.mock('../player/store', () => ({
  usePlayer: Object.assign(() => null, {
    getState: () => ({ current: null, isPlaying: false, queue: null }),
  }),
}))

import { clampMenuPosition } from './ContextMenu'
import { useRouter } from './router'
import { Sidebar } from './Sidebar'
import { getAllMyAlbums, getMyAlbums } from '../spotify/api'
import { clearSpotifyCache, hydrateSpotifySnapshots } from '../spotify/cache'
import { spKeys } from '../spotify/queries'
import { setYouTubeLiked, toggleYouTubeWatchLater } from '../youtube/api'
import { useYtLocal } from '../youtube/localStore'
import { ytVideoToTrack } from '../youtube/normalize'
import { useYtSession } from '../youtube/session'

function setSsr<T extends object>(store: { getInitialState(): T; setState(p: Partial<T>): void }, patch: Partial<T>) {
  store.setState(patch)
  Object.assign(store.getInitialState(), patch)
}

const initialRoute = { ...useRouter.getInitialState() }

beforeEach(() => {
  tauriState.active = false
  invokeMock.mockReset()
  useYtLocal.setState({
    history: [],
    watchLater: [],
    liked: [],
    serverLikedKeys: {},
    serverWatchLaterKeys: {},
    likedOverrides: {},
    watchLaterOverrides: {},
  })
  useYtSession.setState({ phase: 'signed-out', user: null })
})

afterEach(() => {
  Object.assign(useRouter.getInitialState(), initialRoute)
  useRouter.setState(initialRoute, true)
})

describe('audit regressions', () => {
  test('#07 clampMenuPosition keeps full unscaled context menu inside viewport with padding', () => {
    expect(clampMenuPosition(900, 580, 240, 220, 960, 620, 8)).toEqual({ left: 712, top: 392 })
    expect(clampMenuPosition(-20, -10, 240, 220, 960, 620, 8)).toEqual({ left: 8, top: 8 })
  })

  test('#13 setYouTubeLiked and toggleYouTubeWatchLater restore full local state and rethrow on server rejection', async () => {
    tauriState.active = true
    useYtSession.setState({ phase: 'signed-in', user: { name: 'Tester', channelId: 'UC1' } })
    const video = ytVideoToTrack({
      id: 'dQw4w9WgXcQ',
      title: 'Test Clip',
      channelName: 'Channel',
      durationSec: 213,
      thumbnail: '',
      isLive: false,
    })

    invokeMock.mockRejectedValueOnce(new Error('YouTube rejected like'))
    await expect(setYouTubeLiked(video, true)).rejects.toThrow('YouTube rejected like')
    expect(useYtLocal.getState().isLikedLocal(video.key)).toBe(false)
    expect(useYtLocal.getState().getLikedOverride(video.key)).toBeUndefined()
    expect(useYtLocal.getState().liked).toEqual([])

    invokeMock.mockRejectedValueOnce(new Error('YouTube rejected WL'))
    await expect(toggleYouTubeWatchLater(video)).rejects.toThrow('YouTube rejected WL')
    expect(useYtLocal.getState().isInWatchLater(video.key)).toBe(false)
    expect(useYtLocal.getState().watchLater).toEqual([])
  })

  test('#13 concurrent YouTube likes roll back per video and never leak across account switches', async () => {
    tauriState.active = true
    useYtSession.setState({ phase: 'signed-in', user: { name: 'User A', channelId: 'UC_A' } })
    useYtLocal.getState().syncAccount('user:UC_A')
    const vidA = ytVideoToTrack({ id: 'aaaaaaaaaaa', title: 'A', channelName: 'Ch', durationSec: 60, thumbnail: '', isLive: false })
    const vidB = ytVideoToTrack({ id: 'bbbbbbbbbbb', title: 'B', channelName: 'Ch', durationSec: 60, thumbnail: '', isLive: false })

    let rejectA!: (err: Error) => void
    let resolveB!: () => void
    invokeMock
      .mockImplementationOnce(() => new Promise<void>((_, rej) => { rejectA = rej }))
      .mockImplementationOnce(() => new Promise<void>((res) => { resolveB = res }))

    const reqA = setYouTubeLiked(vidA, true)
    const reqB = setYouTubeLiked(vidB, true)
    resolveB()
    await reqB
    rejectA(new Error('A failed'))
    await expect(reqA).rejects.toThrow('A failed')

    // Only vidA rolled back; vidB stays liked
    expect(useYtLocal.getState().isLikedLocal(vidA.key)).toBe(false)
    expect(useYtLocal.getState().isLikedLocal(vidB.key)).toBe(true)

    // In-flight like from User A rejecting after switching to User B must not leak vidA into User B
    let rejectStale!: (err: Error) => void
    invokeMock.mockImplementationOnce(() => new Promise<void>((_, rej) => { rejectStale = rej }))
    const staleReq = setYouTubeLiked(vidB, false)
    useYtLocal.getState().syncAccount('user:UC_B')
    rejectStale(new Error('stale fail'))
    await expect(staleReq).rejects.toThrow('stale fail')
    expect(useYtLocal.getState().owner).toBe('user:UC_B')
    expect(useYtLocal.getState().liked).toEqual([])
    expect(useYtLocal.getState().isLikedLocal(vidB.key)).toBe(false)
  })

  test('#34 unified search input honestly states all platforms even when filtered to VK results', () => {
    const qc = new QueryClient()
    setSsr(useRouter, { route: { name: 'all-search', q: 'kino', filter: 'vk' } })
    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, { client: qc }, createElement(Sidebar)),
    )
    expect(html).toContain('placeholder="На всех площадках"')
    expect(html).not.toContain('placeholder="Поиск в VK"')
    expect(html).toContain('Поиск на всех площадках (фильтр результатов: VK Музыка)')
  })

  test('#33 getMyAlbums(0, 50) never clobbers a complete multi-page spKeys.albums() snapshot with a truncated first page', async () => {
    tauriState.active = true
    const store = new Map<string, string>()
    const prevStorage = globalThis.localStorage
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v) },
        removeItem: (k: string) => { store.delete(k) },
      },
    })
    const makeAlbum = (n: number) => ({
      id: `ALBUMID00000000000${String(n).padStart(4, '0')}`,
      name: `Album ${n}`,
      type: 'album',
    })
    try {
      clearSpotifyCache()
      const page1 = Array.from({ length: 50 }, (_, i) => makeAlbum(i + 1))
      const page2 = [makeAlbum(51)]
      invokeMock
        .mockResolvedValueOnce({ items: page1, total: 51 })
        .mockResolvedValueOnce({ items: page2, total: 51 })

      const full = await getAllMyAlbums()
      expect(full.items).toHaveLength(51)
      expect(full.items.some((a) => a.spotifyId === makeAlbum(51).id)).toBe(true)

      // Subsequent paginated page-1 fetch (e.g. SpotifyAlbumsBody) must NOT overwrite snapshot with only 50 items
      invokeMock.mockResolvedValueOnce({ items: page1, total: 51 })
      const partial = await getMyAlbums(0, 50)
      expect(partial.items).toHaveLength(50)

      const qc = new QueryClient()
      hydrateSpotifySnapshots(qc)
      const hydrated = qc.getQueryData<{ items: { spotifyId?: string }[]; total: number }>(spKeys.albums())
      expect(hydrated?.items).toHaveLength(51)
      expect(hydrated?.items.some((a) => a.spotifyId === makeAlbum(51).id)).toBe(true)
    } finally {
      clearSpotifyCache()
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevStorage })
    }
  })
})
