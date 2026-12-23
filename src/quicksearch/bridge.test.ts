import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { EV, type QuickResults } from '../lib/events'

const h = vi.hoisted(() => ({
  vk: { phase: 'ready', id: 1 },
  yt: { phase: 'signed-out', user: null as { channelId?: string } | null },
  service: { current: 'vk' },
  listener: new Map<string, (e: { payload: unknown }) => void>(),
  emit: vi.fn(),
  search: vi.fn(),
  ytSearch: vi.fn(),
}))

vi.mock('../app/session', () => ({ useSession: { getState: () => h.vk } }))
vi.mock('../app/service', () => ({ useService: { getState: () => h.service } }))
vi.mock('../app/library', () => ({ myTracksKey: () => ['bridge-test-library'] }))
vi.mock('../lib/tauri', () => ({
  invoke: vi.fn(),
  emitTo: h.emit,
  listen: (event: string, cb: (e: { payload: unknown }) => void) => { h.listener.set(event, cb) },
}))
vi.mock('../player/store', () => ({ usePlayer: { getState: () => ({ current: null, isPlaying: false }) } }))
vi.mock('../sc/session', () => ({ useScSession: { getState: () => ({ phase: 'signed-out' }) } }))
vi.mock('../spotify/session', () => ({ useSpotifySession: { getState: () => ({ phase: 'signed-out' }) } }))
vi.mock('../youtube/session', () => ({ useYtSession: { getState: () => h.yt } }))
vi.mock('../youtube/api', () => ({ searchYouTube: h.ytSearch }))
vi.mock('../vk/api', () => ({ getMeId: () => h.vk.id, getTracks: async () => ({ items: [], count: 0 }), searchTracks: h.search }))

const { startQuickSearch } = await import('./bridge')
startQuickSearch()

const query = (q: string) => h.listener.get(EV.quickQuery)?.({ payload: { q, seq: 1 } })
const displayed = () => h.emit.mock.lastCall?.[2] as QuickResults | undefined

beforeEach(() => {
  h.vk.phase = 'ready'
  h.vk.id = 1
  h.yt.phase = 'signed-out'
  h.yt.user = null
  h.service.current = 'vk'
  h.emit.mockClear()
  h.search.mockReset()
  h.ytSearch.mockReset()
  vi.stubGlobal('document', { documentElement: { style: { getPropertyValue: () => '' } } })
})

afterEach(() => vi.unstubAllGlobals())

test('quick search prompts for sign-in and skips catalog requests while signed out', () => {
  h.vk.phase = 'none'
  query('song')

  expect(h.search).not.toHaveBeenCalled()
  expect(displayed()).toMatchObject({ loading: false, own: [], others: [], error: expect.stringContaining('Войдите в аккаунт') })
})

test('quick search supports YouTube guest search even when signed out', async () => {
  h.service.current = 'youtube'
  h.yt.phase = 'signed-out'
  h.ytSearch.mockResolvedValueOnce({ videos: [] })
  query('clip')

  await vi.waitFor(() => expect(h.ytSearch).toHaveBeenCalledWith('clip'))
  await vi.waitFor(() =>
    expect(displayed()).toMatchObject({
      service: 'youtube',
      loading: false,
      error: null,
    }),
  )
})

test('quick search allows switching service via query override', async () => {
  h.service.current = 'vk'
  h.ytSearch.mockResolvedValueOnce({ videos: [] })
  h.listener.get(EV.quickQuery)?.({ payload: { q: 'override-clip', seq: 2, service: 'youtube' } })

  await vi.waitFor(() => expect(h.ytSearch).toHaveBeenCalledWith('override-clip'))
  await vi.waitFor(() => expect(displayed()).toMatchObject({ service: 'youtube', loading: false, error: null }))
})

test('quick search discards a reply from the previous account', async () => {
  let resolve!: (response: { items: [] }) => void
  h.search.mockReturnValueOnce(new Promise((done) => { resolve = done }))
  query('test track')

  await vi.waitFor(() => expect(h.search).toHaveBeenCalledOnce())
  h.vk.id = 2
  resolve({ items: [] })

  await vi.waitFor(() => expect(displayed()).toMatchObject({
    loading: false, own: [], others: [], error: 'Аккаунт или площадка изменились. Повторите поиск.',
  }))
})
