import { beforeEach, describe, expect, test, vi } from 'vitest'
import { EV } from '../lib/events'

const h = vi.hoisted(() => {
  const listeners = new Map<string, (e: { payload: unknown }) => void>()
  return {
    listeners,
    status: { state: 'none' as 'pending' | 'none' | 'ready', userId: undefined as number | undefined } as {
      state: 'pending' | 'none' | 'ready'
      userId?: number
      browser?: boolean
      browserAvailable?: boolean
      user?: { id: number; name: string; photo?: string } | null
    },
    me: { id: 777, name: 'Иван', photo: 'https://vk/u.jpg' },
    meError: false,
    getMeCalls: 0,
    meId: 0,
    invokes: [] as string[],
    browserLoginHandler: undefined as (() => Promise<unknown>) | undefined,
    statusRequest: undefined as (() => Promise<{ state: 'pending' | 'none' | 'ready'; userId?: number; browser?: boolean; browserAvailable?: boolean }>) | undefined,
    commandError: undefined as string | undefined,
  }
})

vi.mock('../lib/tauri', () => ({
  isTauri: () => true,
  invoke: async (cmd: string) => {
    h.invokes.push(cmd)
    if (cmd === 'session_status') return h.statusRequest ? h.statusRequest() : h.status
    if (cmd === 'session_browser_login' && h.browserLoginHandler) return h.browserLoginHandler()
    if (h.commandError) throw h.commandError
    return null
  },
  listen: async (event: string, cb: (e: { payload: unknown }) => void) => {
    h.listeners.set(event, cb)
    return () => {
      h.listeners.delete(event)
    }
  },
}))

vi.mock('../vk/api', () => ({
  setMeId: (id: number) => {
    h.meId = id
  },
  getMeId: () => h.meId,
  getMe: async () => {
    h.getMeCalls++
    if (h.meError) throw new Error('restricted')
    return h.me
  },
}))

vi.mock('../player/store', () => ({
  usePlayer: { getState: () => ({ updateTrack() {} }) },
}))

const { queryClient } = await import('./queryClient')
const { initSession, useSession } = await import('./session')

beforeEach(() => {
  queryClient.clear()
  h.listeners.clear()
  h.invokes.length = 0
  h.meId = 0
  h.meError = false
  h.getMeCalls = 0
  h.status = { state: 'none', userId: undefined, browser: false, browserAvailable: false }
  h.browserLoginHandler = undefined
  h.statusRequest = undefined
  h.commandError = undefined
  useSession.setState({ phase: 'pending', user: null, browser: false, browserAvailable: false, browserPending: false, loggingIn: false, busy: false, error: null, loginGuidance: null })
})

describe('VK session initialization and events', () => {
  test('initSession still hydrates user profile when Rust reports ready with userId=0', async () => {
    h.status = { state: 'ready', userId: 0 }
    await initSession()
    expect(useSession.getState().phase).toBe('ready')
    expect(useSession.getState().user).toEqual(h.me)
    expect(h.meId).toBe(777)
  })

  test('closing the VK login window emits session:login-closed and clears loggingIn', async () => {
    h.status = { state: 'none', userId: undefined }
    await initSession()
    useSession.setState({ loggingIn: true, busy: true })

    h.listeners.get(EV.sessionLoginClosed)?.({ payload: null })
    expect(useSession.getState().loggingIn).toBe(false)
    expect(useSession.getState().busy).toBe(false)
  })

  test('session:logged-out clears user and sets phase to none', async () => {
    h.status = { state: 'ready', userId: 777 }
    await initSession()
    expect(useSession.getState().phase).toBe('ready')

    h.listeners.get(EV.sessionLoggedOut)?.({ payload: null })
    expect(useSession.getState().phase).toBe('none')
    expect(useSession.getState().user).toBeNull()
    expect(h.meId).toBe(0)
  })

  test('a newer ready event wins over the startup status', async () => {
    let resolveStatus!: (s: { state: 'none' }) => void
    h.statusRequest = () => new Promise((resolve) => { resolveStatus = resolve })
    const startup = initSession()
    await vi.waitFor(() => expect(resolveStatus).toBeDefined())

    h.listeners.get(EV.sessionReady)?.({ payload: { userId: 777 } })
    resolveStatus({ state: 'none' })
    await startup

    expect(useSession.getState()).toMatchObject({ phase: 'ready', user: h.me })
  })

  test('a failed startup status or login reaches an actionable state', async () => {
    h.statusRequest = async () => { throw new Error('IPC unavailable') }
    await initSession()
    expect(useSession.getState()).toMatchObject({ phase: 'none', error: expect.any(String) })

    h.commandError = 'VK WebView is missing'
    await useSession.getState().login()
    expect(useSession.getState()).toMatchObject({ loggingIn: false, error: expect.any(String) })
  })

  test('switching accounts clears the previous profile and cached routes', async () => {
    useSession.setState({ phase: 'ready', user: { id: 555, name: 'Warm' } })
    queryClient.setQueryData(['tracks', 555], { items: [] })
    h.status = { state: 'ready', userId: 777 }

    await initSession()

    expect(queryClient.getQueryData(['tracks', 555])).toBeUndefined()
    expect(useSession.getState().user).toEqual(h.me)
  })

  test('initSession preserves existing positive userId when ready arrives with userId=0 and clears warm VK queries on none', async () => {
    h.meId = 555
    useSession.setState({ phase: 'ready', user: { id: 555, name: 'Warm' } })
    queryClient.setQueryData(['tracks', 555], { items: [] })
    queryClient.setQueryData(['sc-likes', 7], { items: [] })

    // If Rust status is none after warm hydration, VK queries must be cleared while SC queries remain.
    h.status = { state: 'none', userId: undefined }
    await initSession()
    expect(useSession.getState().phase).toBe('none')
    expect(queryClient.getQueryData(['tracks', 555])).toBeUndefined()
    expect(queryClient.getQueryData(['sc-likes', 7])).toBeDefined()

    // When ready arrives with userId=0 while meId is already known, never clobber meId to 0.
    h.meId = 555
    h.status = { state: 'ready', userId: 0 }
    const origMe = h.me
    h.me = { id: 555, name: 'Warm', photo: 'https://vk/w.jpg' }
    await initSession()
    expect(h.meId).toBe(555)
    h.me = origMe
  })

  test('closing a previous embedded window does not leave browser progress stuck', async () => {
    h.status = { state: 'none', browserAvailable: true }
    let finish!: (status: unknown) => void
    h.browserLoginHandler = () => new Promise(resolve => { finish = resolve })
    await initSession()
    const pending = useSession.getState().loginInBrowser()
    h.listeners.get(EV.sessionLoginClosed)?.({ payload: null })
    finish({ state: 'none' })
    await pending
    expect(useSession.getState()).toMatchObject({ phase: 'none', browserPending: false,
      loginGuidance: null, error: expect.stringContaining('не подтвердил') })
  })

  test('VK browser OAuth tracks browser-returned progress and preserves VK ID profile when users.get fails', async () => {
    h.status = { state: 'none', userId: undefined, browser: false, browserAvailable: true }
    h.meError = true
    let complete!: (value: unknown) => void
    h.browserLoginHandler = () => new Promise((resolve) => { complete = resolve })

    await initSession()
    expect(useSession.getState().browserAvailable).toBe(true)

    const pending = useSession.getState().loginInBrowser()
    expect(h.invokes).toContain('session_browser_login')
    expect(useSession.getState()).toMatchObject({ phase: 'none', browserPending: true, loginGuidance: null })

    h.listeners.get(EV.sessionBrowserReturned)?.({ payload: null })
    expect(useSession.getState().loginGuidance).toBe('Проверяем аккаунт VK…')
    h.listeners.get(EV.sessionBrowserReturned)?.({ payload: false })
    expect(useSession.getState().loginGuidance).toBeNull()
    h.listeners.get(EV.sessionBrowserReturned)?.({ payload: true })
    expect(useSession.getState().loginGuidance).toBe('Проверяем аккаунт VK…')

    const browserProfile = { id: 901, name: 'Мария Соколова', photo: 'https://vk/m.jpg' }
    complete({ state: 'ready', userId: 901, browser: true, browserAvailable: true, user: browserProfile })
    await pending

    expect(useSession.getState()).toMatchObject({
      phase: 'ready',
      browser: true,
      browserPending: false,
      loginGuidance: null,
      user: browserProfile,
    })
    expect(h.meId).toBe(901)
    expect(h.getMeCalls).toBe(0)
  })

  test('skips vk.getMe when browser OAuth restores or emits a valid VK ID profile, but calls it for web sessions or missing profile', async () => {
    const browserProfile = { id: 902, name: 'Анна Петрова', photo: 'https://vk/a.jpg' }
    h.status = { state: 'ready', userId: 902, browser: true, browserAvailable: true, user: browserProfile }
    await initSession()
    expect(useSession.getState()).toMatchObject({ phase: 'ready', browser: true, user: browserProfile })
    expect(h.meId).toBe(902)
    expect(h.getMeCalls).toBe(0)

    // A live session:ready event for a browser session with a valid VK ID user also skips users.get,
    // normalizes Rust `photo: null` to undefined, and updates profile fields for the same userId.
    const nextProfile = { id: 903, name: 'Павел Смирнов', photo: null as unknown as string }
    h.listeners.get(EV.sessionReady)?.({ payload: { userId: 903, browser: true, user: nextProfile } })
    await Promise.resolve()
    expect(useSession.getState()).toMatchObject({ phase: 'ready', browser: true, user: { id: 903, name: 'Павел Смирнов' } })
    expect(useSession.getState().user?.photo).toBeUndefined()
    expect(h.meId).toBe(903)
    expect(h.getMeCalls).toBe(0)

    const updatedSameUser = { id: 903, name: 'Павел С.', photo: 'https://vk/p2.jpg' }
    h.listeners.get(EV.sessionReady)?.({ payload: { userId: 903, browser: true, user: updatedSameUser } })
    await Promise.resolve()
    expect(useSession.getState().user).toEqual(updatedSameUser)
    expect(h.getMeCalls).toBe(0)

    // An invalid VK ID profile must not pollute state and falls back to vk.getMe().
    h.meError = true
    h.listeners.get(EV.sessionReady)?.({ payload: { userId: 905, browser: true, user: { id: 905, name: '   ' } } })
    await vi.waitFor(() => expect(h.getMeCalls).toBe(1))
    expect(useSession.getState().user).toBeNull()
    h.meError = false

    // Without a VK ID profile (or for WebView sessions), vk.getMe is still used.
    h.listeners.get(EV.sessionReady)?.({ payload: { userId: 904, browser: true, user: null } })
    await vi.waitFor(() => expect(h.getMeCalls).toBe(2))
    expect(useSession.getState().user).toEqual(h.me)
  })

  test('cancelling VK browser OAuth invokes cancel and ignores a late resolution', async () => {
    h.status = { state: 'none', userId: undefined, browser: false, browserAvailable: true }
    let complete!: (value: unknown) => void
    h.browserLoginHandler = () => new Promise((resolve) => { complete = resolve })

    await initSession()
    const pending = useSession.getState().loginInBrowser()
    await useSession.getState().cancelBrowserLogin()
    expect(h.invokes).toContain('session_browser_cancel')

    complete({ state: 'ready', userId: 901, browser: true, browserAvailable: true })
    await pending

    expect(useSession.getState()).toMatchObject({
      phase: 'none',
      browser: false,
      browserPending: false,
      user: null,
    })
  })

  test('preserves browserAvailable from session_status even when session:logged-out fires first', async () => {
    let resolveStatus!: (s: { state: 'none'; browserAvailable: boolean }) => void
    h.statusRequest = () => new Promise((resolve) => { resolveStatus = resolve })

    const startup = initSession()
    await vi.waitFor(() => expect(resolveStatus).toBeDefined())

    // Simulate Rust emitting session:logged-out before session_status returns.
    h.listeners.get(EV.sessionLoggedOut)?.({ payload: null })
    expect(useSession.getState().phase).toBe('none')

    resolveStatus({ state: 'none', browserAvailable: true })
    await startup

    expect(useSession.getState()).toMatchObject({ phase: 'none', browserAvailable: true })
  })
})
