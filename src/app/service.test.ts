import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { Track } from '../vk/models'

type RouterMod = typeof import('./router')
type ServiceMod = typeof import('./service')
let router: RouterMod
let service: ServiceMod

beforeEach(async () => {
  vi.resetModules()
  router = await import('./router')
  service = await import('./service')
  await service.initService()
})

const route = () => router.useRouter.getState().route

describe('routes and services', () => {
  test('Spotify has its own rail entry and returns to its last Spotify page', () => {
    service.useService.getState().select('spotify')
    expect(route()).toEqual({ name: 'spotify' })
    expect(router.routeService(route())).toBe('spotify')
    router.useRouter.getState().push({ name: 'spotify', page: 'library' })
    service.useService.getState().select('vk')
    service.useService.getState().select('spotify')
    expect(route()).toEqual({ name: 'spotify', page: 'library' })
    expect(service.SERVICES.find(item => item.id === 'spotify')?.name).toBe('Spotify')
    expect(service.accountFor('spotify', null, null)?.name).toBe('Spotify')
  })
  test('routeService', () => {
    expect(router.routeService({ name: 'sc-likes' })).toBe('sc')
    expect(router.routeService({ name: 'home' })).toBe('vk')
    expect(router.routeService({ name: 'playlist', ownerId: 1, id: 2 })).toBe('vk')
    expect(router.routeService({ name: 'recent' })).toBeNull()
    expect(router.routeService({ name: 'settings' })).toBeNull()
  })

  test('artistRoute opens a SoundCloud profile for a SoundCloud track', () => {
    const sc = { service: 'sc', artist: 'x', artists: [{ id: '55', name: 'x' }] } as Track
    expect(router.artistRoute(sc, sc.artists[0])).toEqual({ name: 'sc-user', id: 55, title: 'x' })
    expect(router.artistRoute(sc, { name: 'Независимый артист' })).toEqual({ name: 'sc-search', q: 'Независимый артист' })
    expect(router.artistRoute(sc, { id: '0', name: 'x' })).toEqual({ name: 'sc-search', q: 'x' })
    const vk = { artist: 'y', artists: [{ id: 'a1', name: 'y' }] } as Track
    expect(router.artistRoute(vk, vk.artists[0])).toEqual({ name: 'artist', id: 'a1', artist: 'y' })
    expect(router.artistRoute(vk)).toEqual({ name: 'artist', id: 'a1', artist: 'y' })
  })

  test("select goes to the service's home first, then back to where you were", () => {
    service.useService.getState().select('sc')
    expect(route()).toEqual({ name: 'sc-home' })
    router.useRouter.getState().push({ name: 'sc-likes' })
    service.useService.getState().select('vk')
    expect(route()).toEqual({ name: 'home' })
    service.useService.getState().select('sc')
    expect(route()).toEqual({ name: 'sc-likes' })
  })

  test('going to a SoundCloud page switches the rail; a shared page does not', () => {
    router.useRouter.getState().push({ name: 'sc-stream' })
    expect(service.useService.getState().current).toBe('sc')
    router.useRouter.getState().push({ name: 'recent' })
    expect(service.useService.getState().current).toBe('sc')
    router.useRouter.getState().push({ name: 'home' })
    expect(service.useService.getState().current).toBe('vk')
  })
})

describe('the account in the sidebar', () => {
  test('follows the selected service', () => {
    const vkUser = { name: 'Дима', photo: 'https://vk/p.jpg' }
    const scUser = { id: 7, name: 'listener', avatar: 'https://sc/a.jpg' }
    expect(service.accountFor('vk', vkUser, scUser)).toEqual({ name: 'Дима', photo: 'https://vk/p.jpg' })
    expect(service.accountFor('sc', vkUser, scUser)).toEqual({ name: 'listener', photo: 'https://sc/a.jpg' })
    expect(service.accountFor('sc', vkUser, null)).toEqual({ name: 'SoundCloud', photo: undefined })
    const noPicture = { id: 7, name: 'listener', avatar: null }
    expect(service.accountFor('sc', vkUser, noPicture)).toEqual({ name: 'listener', photo: undefined })
  })
})

describe('«Моё»', () => {
  test('routeSection puts albums and recent under «Моё»', () => {
    expect(router.routeSection({ name: 'albums' })).toBe('mine')
    expect(router.routeSection({ name: 'album', id: '0123456789abcdef' })).toBe('mine')
    expect(router.routeSection({ name: 'recent' })).toBe('mine')
    expect(router.routeSection({ name: 'settings' })).toBeNull()
    expect(router.routeSection({ name: 'sc-likes' })).toBe('sc')
    expect(router.routeSection({ name: 'home' })).toBe('vk')
  })

  test('going to «Моё» keeps the service the search works in', () => {
    router.useRouter.getState().push({ name: 'sc-stream' })
    router.useRouter.getState().push({ name: 'albums' })
    expect(service.useService.getState().current).toBe('sc')
    router.useRouter.getState().push({ name: 'album', id: '0123456789abcdef' })
    expect(service.useService.getState().current).toBe('sc')
  })
})

test('SoundCloud and Spotify are remembered as where the app opens only once signed in', () => {
  expect(service.remembers('sc', 'signed-in')).toBe(true)
  expect(service.remembers('sc', 'checking')).toBe(false)
  expect(service.remembers('sc', 'signed-out')).toBe(false)
  expect(service.remembers('vk', 'signed-out')).toBe(true)
  expect(service.remembers('spotify', 'signed-out', 'signed-out')).toBe(false)
  expect(service.remembers('spotify', 'signed-out', 'checking')).toBe(false)
  expect(service.remembers('spotify', 'signed-out', 'signed-in')).toBe(true)
})

test('signing in while already viewing Spotify or SoundCloud persists the active service', async () => {
  const store = new Map<string, string>()
  const prevStorage = (globalThis as Record<string, unknown>).localStorage
  ;(globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, String(v))
    },
    removeItem: (k: string) => {
      store.delete(k)
    },
    clear: () => store.clear(),
  }
  try {
    const [{ useSpotifySession }, { useScSession }] = await Promise.all([
      import('../spotify/session'),
      import('../sc/session'),
    ])
    useSpotifySession.setState({ phase: 'signed-out' })
    useScSession.setState({ phase: 'signed-out' })

    // Selecting Spotify while signed-out does NOT persist 'spotify'.
    service.useService.getState().select('spotify')
    expect(service.useService.getState().current).toBe('spotify')
    expect(store.get('nocturne:service')).toBeUndefined()

    // Signing in while still on Spotify DOES persist 'spotify'.
    useSpotifySession.setState({ phase: 'signed-in' })
    expect(store.get('nocturne:service')).toBe(JSON.stringify('spotify'))

    // Same for SoundCloud: selecting while signed-out keeps prior saved value, signing in persists 'sc'.
    service.useService.getState().select('sc')
    expect(service.useService.getState().current).toBe('sc')
    expect(store.get('nocturne:service')).toBe(JSON.stringify('spotify'))
    useScSession.setState({ phase: 'signed-in' })
    expect(store.get('nocturne:service')).toBe(JSON.stringify('sc'))

    // Expiring an inactive account leaves the saved active account in place.
    useSpotifySession.setState({ phase: 'signed-out' })
    expect(store.get('nocturne:service')).toBe(JSON.stringify('sc'))

    // Expiring the saved account keeps this page available for sign-in and opens VK next time.
    useScSession.setState({ phase: 'signed-out' })
    expect(route()).toEqual({ name: 'sc-home' })
    expect(store.get('nocturne:service')).toBe(JSON.stringify('vk'))
  } finally {
    ;(globalThis as Record<string, unknown>).localStorage = prevStorage
  }
})

test('handleAuthReturned switches to the returning service without leaving Settings', () => {
  service.handleAuthReturned('spotify')
  expect(route()).toEqual({ name: 'spotify' })
  service.handleAuthReturned('sc')
  expect(route()).toEqual({ name: 'sc-home' })
  service.handleAuthReturned('vk')
  expect(route()).toEqual({ name: 'home' })

  // Staying on Settings preserves the Accounts page when auth returns.
  router.useRouter.getState().push({ name: 'settings' })
  service.handleAuthReturned('spotify')
  expect(route()).toEqual({ name: 'settings' })
})

test('initService registers auth:returned before draining a cold-launch deep-link return', async () => {
  const events: string[] = []
  let authReturnedCb: ((e: { payload?: { service?: 'vk' | 'sc' | 'spotify' | null } }) => void) | undefined
  vi.resetModules()
  const [tauri, persist, freshRouter, freshService] = await Promise.all([
    import('../lib/tauri'),
    import('../lib/persist'),
    import('./router'),
    import('./service'),
  ])
  const loadSpy = vi.spyOn(persist, 'loadJSON').mockResolvedValueOnce('sc')
  const saveSpy = vi.spyOn(persist, 'saveJSON').mockResolvedValue(undefined)
  const tauriSpy = vi.spyOn(tauri, 'isTauri').mockReturnValue(true)
  const listenSpy = vi.spyOn(tauri, 'listen').mockImplementation(async (event, cb) => {
    events.push(`listen:${event}`)
    if (event === 'auth:returned') authReturnedCb = cb as typeof authReturnedCb
    return () => {}
  })
  const invokeSpy = vi.spyOn(tauri, 'invoke').mockImplementation(async (cmd) => {
    events.push(`invoke:${cmd}`)
    if (cmd === 'deep_link_take_return') return 'spotify'
    return null
  })
  try {
    await freshService.initService()

    expect(events).toEqual(['listen:auth:returned', 'invoke:deep_link_take_return'])
    expect(freshRouter.useRouter.getState().route).toEqual({ name: 'spotify' })
    expect(freshRouter.useRouter.getState().canBack).toBe(false)
    expect(freshRouter.useRouter.getState().stack).toEqual([{ name: 'spotify' }])
    expect(freshService.useService.getState().current).toBe('spotify')

    authReturnedCb?.({ payload: { service: 'vk' } })
    expect(freshRouter.useRouter.getState().route).toEqual({ name: 'home' })
    expect(freshService.useService.getState().current).toBe('vk')
  } finally {
    invokeSpy.mockRestore()
    listenSpy.mockRestore()
    tauriSpy.mockRestore()
    saveSpy.mockRestore()
    loadSpy.mockRestore()
  }
})

test('a newer live auth:returned event arriving while deep_link_take_return is in flight wins over the cold-launch return', async () => {
  let authReturnedCb: ((e: { payload?: { service?: 'vk' | 'sc' | 'spotify' | null } }) => void) | undefined
  let resolveReturn!: (value: 'vk' | 'sc' | 'spotify' | null) => void
  vi.resetModules()
  const [tauri, persist, freshRouter, freshService] = await Promise.all([
    import('../lib/tauri'),
    import('../lib/persist'),
    import('./router'),
    import('./service'),
  ])
  const loadSpy = vi.spyOn(persist, 'loadJSON').mockResolvedValueOnce('sc')
  const saveSpy = vi.spyOn(persist, 'saveJSON').mockResolvedValue(undefined)
  const tauriSpy = vi.spyOn(tauri, 'isTauri').mockReturnValue(true)
  const listenSpy = vi.spyOn(tauri, 'listen').mockImplementation(async (event, cb) => {
    if (event === 'auth:returned') authReturnedCb = cb as typeof authReturnedCb
    return () => {}
  })
  const invokeSpy = vi.spyOn(tauri, 'invoke').mockImplementation((cmd) => {
    if (cmd === 'deep_link_take_return') return new Promise((resolve) => { resolveReturn = resolve })
    return Promise.resolve(null)
  })
  try {
    const init = freshService.initService()
    await vi.waitFor(() => expect(resolveReturn).toBeDefined())
    // Generic return without a service must not suppress a concrete live/cold return.
    authReturnedCb?.({ payload: { service: null } })
    // Live return to VK arrives before the cold-launch return promise resolves.
    authReturnedCb?.({ payload: { service: 'vk' } })
    resolveReturn('spotify')
    await init

    expect(freshRouter.useRouter.getState().route).toEqual({ name: 'home' })
    expect(freshService.useService.getState().current).toBe('vk')
  } finally {
    invokeSpy.mockRestore()
    listenSpy.mockRestore()
    tauriSpy.mockRestore()
    saveSpy.mockRestore()
    loadSpy.mockRestore()
  }
})
