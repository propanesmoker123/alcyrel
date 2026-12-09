import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { readSpotifySessionSnapshot, writeSpotifyQuerySnapshot, writeSpotifySessionSnapshot } from './cache'

const h = vi.hoisted(() => ({
  tauri: true,
  invokes: [] as Array<{ cmd: string; args?: Record<string, unknown> }>,
  statusReply: { open: true, phase: 'ready', account: null, enabled: true, loginWaiting: false } as Record<string, unknown>,
  statusHandler: undefined as (() => Promise<unknown>) | undefined,
  browserLoginHandler: undefined as (() => Promise<unknown>) | undefined,
  meReply: null as { id: string; name: string; avatar?: string } | Error | null,
  logoutError: null as string | null,
}))

vi.mock('../lib/tauri', () => ({
  isTauri: () => h.tauri,
  invoke: async (cmd: string, args?: Record<string, unknown>) => {
    h.invokes.push({ cmd, args })
    if (cmd === 'spotify_status') {
      const kind = (args?.request as { kind?: string } | undefined)?.kind
      if (kind === 'logout') {
        if (h.logoutError) throw h.logoutError
        return { ok: true }
      }
      if (kind === 'browser_login' && h.browserLoginHandler) {
        return h.browserLoginHandler()
      }
      if (kind === 'browser_cancel') {
        return { ok: true }
      }
      if (h.statusHandler) {
        return h.statusHandler()
      }
      return h.statusReply
    }
    return null
  },
  listen: vi.fn(async () => () => {}),
}))

vi.mock('../lib/persist', () => ({
  loadJSON: async () => null,
  saveJSON: async () => {},
}))

vi.mock('./api', () => ({
  getMe: async () => {
    if (h.meReply instanceof Error) throw h.meReply
    return h.meReply
  },
}))

const { queryClient } = await import('../app/queryClient')
const { isSpotifySignedOut, spotifyError } = await import('./status')
const { useSpotifySession } = await import('./session')

beforeEach(() => {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  })
  queryClient.clear()
  h.tauri = true
  h.invokes.length = 0
  h.statusReply = { open: true, phase: 'ready', account: null, enabled: true, loginWaiting: false }
  h.statusHandler = undefined
  h.browserLoginHandler = undefined
  h.meReply = null
  h.logoutError = null
  useSpotifySession.setState({
    phase: 'checking',
    user: null,
    filterEnabled: true,
    loginOpen: false,
    loginPending: false,
    loginGuidance: null,
    loggingOut: false,
    disconnected: false,
    logoutFailed: false,
    error: null,
    regionBlocked: false,
    drm: null,
    patchedCount: 0,
  })
})

afterEach(() => vi.unstubAllGlobals())

describe('Spotify session auth state machine', () => {
  test('never marks a logged-out user as signed-in when /me rejects with SIGNED_OUT', async () => {
    h.statusReply = { open: true, phase: 'ready', account: null, enabled: true, loginWaiting: false }
    h.meReply = new Error('SIGNED_OUT')

    await useSpotifySession.getState().refresh(true)
    const st = useSpotifySession.getState()
    expect(st.phase).toBe('signed-out')
    expect(st.user).toBeNull()
  })

  test('does not promote account=null to signed-in on a bare synthetic placeholder profile', async () => {
    h.statusReply = { open: true, phase: 'ready', account: null, enabled: true, loginWaiting: false }
    h.meReply = { id: 'spotify_user', name: 'Spotify' }

    await useSpotifySession.getState().refresh(true)
    const st = useSpotifySession.getState()
    expect(st.phase).toBe('signed-out')
    expect(st.user).toBeNull()
  })

  test('does not show saved recommendations before the same live account is verified', async () => {
    const profile = { id: 'u1', name: 'Alex' }
    const home = { sections: [{ title: 'Alex Home' }] }
    writeSpotifySessionSnapshot(true, profile)
    writeSpotifyQuerySnapshot(['sp-home'], home)
    h.statusReply = { open: true, phase: 'loading' }

    await useSpotifySession.getState().refresh(true)
    expect(useSpotifySession.getState()).toMatchObject({ phase: 'checking', user: null })
    expect(queryClient.getQueryData(['sp-home'])).toBeUndefined()

    h.statusReply = { open: true, phase: 'ready', account: 'in', accountSource: 'cookie' }
    h.meReply = profile
    await useSpotifySession.getState().refresh()
    expect(useSpotifySession.getState()).toMatchObject({ phase: 'signed-in', user: profile })
    expect(queryClient.getQueryData(['sp-home'])).toEqual(home)
  })

  test('switching to a different profile clears the previous account data', async () => {
    const profile = { id: 'u1', name: 'Alex' }
    writeSpotifySessionSnapshot(true, profile)
    writeSpotifyQuerySnapshot(['sp-home'], { sections: [{ title: 'Alex Home' }] })
    useSpotifySession.setState({ phase: 'signed-in', user: profile })
    queryClient.setQueryData(['sp-home'], { sections: [] })
    h.meReply = { id: 'u2', name: 'Sam' }

    await useSpotifySession.getState().refresh(true)
    expect(useSpotifySession.getState()).toMatchObject({ phase: 'signed-in', user: h.meReply })
    expect(readSpotifySessionSnapshot()?.user).toEqual(h.meReply)
    expect(queryClient.getQueryData(['sp-home'])).toBeUndefined()
  })

  test('browser preview remains signed-out when Spotify is unavailable', async () => {
    h.tauri = false
    await useSpotifySession.getState().refresh(true)
    expect(useSpotifySession.getState()).toMatchObject({ phase: 'signed-out', user: null })
    expect(h.invokes).toEqual([])
  })

  test('sign-in opens the app window and only authorizes after the player confirms the account', async () => {
    h.statusReply = { open: false, phase: 'loading', loginOpen: true }
    useSpotifySession.setState({ phase: 'signed-out', disconnected: true })
    const { login, refresh } = useSpotifySession.getState()
    await login()
    expect(h.invokes).toEqual([
      { cmd: 'spotify_status', args: { request: { kind: 'login_start' } } },
      { cmd: 'spotify_status', args: undefined },
    ])
    expect(useSpotifySession.getState()).toMatchObject({
      phase: 'signed-out', loginOpen: true, loginPending: false, disconnected: false,
    })

    h.statusReply = { open: true, phase: 'ready', account: 'in', loginOpen: false }
    h.meReply = { id: 'real_user', name: 'Alex' }
    await refresh()
    expect(useSpotifySession.getState()).toMatchObject({ phase: 'signed-in', user: h.meReply, loginOpen: false })
  })

  test('marks signed-in with real profile when status confirms account=in', async () => {
    h.statusReply = { open: true, phase: 'ready', account: 'in', enabled: true, loginWaiting: false }
    h.meReply = { id: 'real_user_123', name: 'Alex', avatar: 'https://i.scdn.co/image/abc' }

    await useSpotifySession.getState().refresh(true)
    const st = useSpotifySession.getState()
    expect(st.phase).toBe('signed-in')
    expect(st.user).toEqual(h.meReply)
    expect(st.regionBlocked).toBe(false)
  })

  test('marks regionBlocked and signed-out on region phase', async () => {
    h.statusReply = { open: true, phase: 'region', account: null, enabled: true, loginWaiting: false }

    await useSpotifySession.getState().refresh(true)
    const st = useSpotifySession.getState()
    expect(st.phase).toBe('signed-out')
    expect(st.regionBlocked).toBe(true)
  })

  test('logout flips state to signed-out immediately, clears Spotify queries, and requests Rust logout', async () => {
    useSpotifySession.setState({ phase: 'signed-in', user: { id: 'u1', name: 'Alex' } })
    queryClient.setQueryData(['sp-home'], { sections: [] })
    queryClient.setQueryData(['tracks', 1], { items: [] })

    const p = useSpotifySession.getState().logout()
    expect(useSpotifySession.getState().phase).toBe('signed-out')
    expect(useSpotifySession.getState().user).toBeNull()
    await p

    expect(queryClient.getQueryData(['sp-home'])).toBeUndefined()
    expect(queryClient.getQueryData(['tracks', 1])).toBeDefined()
    expect(h.invokes).toContainEqual({ cmd: 'spotify_status', args: { request: { kind: 'logout' } } })
  })

  test('reports a profile clear failure and does not reconnect on a passive refresh', async () => {
    h.logoutError = 'Не удалось очистить сессию Spotify. Повторите выход.'
    h.meReply = { id: 'u1', name: 'Alex' }
    useSpotifySession.setState({ phase: 'signed-in', user: h.meReply })

    await useSpotifySession.getState().logout()
    await useSpotifySession.getState().refresh()
    expect(useSpotifySession.getState()).toMatchObject({ phase: 'signed-out', user: null, error: h.logoutError, logoutFailed: true })

    h.logoutError = null
    await useSpotifySession.getState().logout()
    expect(useSpotifySession.getState()).toMatchObject({ phase: 'signed-out', error: null, logoutFailed: false })
  })

  test('waits for real verification even when a cookie hint is present and profile is missing', async () => {
    h.statusReply = { open: true, phase: 'ready', account: 'in', accountSource: 'cookie' }
    await useSpotifySession.getState().refresh(true)
    expect(useSpotifySession.getState()).toMatchObject({ phase: 'signed-out', user: null })
  })

  test('signs in when cookie handoff returns a DOM-confirmed spotify_user placeholder before Pathfinder hydrates', async () => {
    h.statusReply = { open: true, phase: 'ready', account: 'in', accountSource: 'cookie' }
    h.meReply = { id: 'spotify_user', name: 'Alex' }
    await useSpotifySession.getState().refresh(true)
    expect(useSpotifySession.getState()).toMatchObject({
      phase: 'signed-in',
      user: { id: 'spotify_user', name: 'Alex' },
    })
  })

  test('breaks expired sp_dc loop: cookie-only account=in signs out when /me rejects with SIGNED_OUT', async () => {
    h.statusReply = {
      open: true,
      phase: 'ready',
      account: 'in',
      accountSource: 'cookie',
      enabled: true,
      loginWaiting: false,
    }
    h.meReply = new Error('SIGNED_OUT')

    await useSpotifySession.getState().refresh(true)
    const st = useSpotifySession.getState()
    expect(st.phase).toBe('signed-out')
    expect(st.user).toBeNull()
  })

  test('clears a stale page account indicator and cached home when /me reports SIGNED_OUT', async () => {
    useSpotifySession.setState({ phase: 'signed-in', user: { id: 'u1', name: 'Alex' } })
    queryClient.setQueryData(['sp-home'], { sections: [] })
    h.statusReply = {
      open: true,
      phase: 'ready',
      account: 'in',
      accountSource: 'page',
      enabled: true,
      loginWaiting: false,
    }
    h.meReply = new Error('SIGNED_OUT')

    await useSpotifySession.getState().refresh(true)
    const st = useSpotifySession.getState()
    expect(st.phase).toBe('signed-out')
    expect(st.user).toBeNull()
    expect(queryClient.getQueryData(['sp-home'])).toBeUndefined()
  })

  test('keeps an already verified session when the profile lookup fails with a temporary network error', async () => {
    const user = { id: 'u1', name: 'Alex' }
    useSpotifySession.setState({ phase: 'signed-in', user })
    h.statusReply = { open: true, phase: 'ready', account: 'in', accountSource: 'page' }
    h.meReply = new Error('NETWORK_ERROR')

    await useSpotifySession.getState().refresh(true)
    expect(useSpotifySession.getState()).toMatchObject({ phase: 'signed-in', user })
  })

  test('formats SIGNED_OUT into a user-facing Russian message', () => {
    expect(isSpotifySignedOut(new Error('SIGNED_OUT'))).toBe(true)
    expect(isSpotifySignedOut('Ошибка запроса Spotify (HTTP_500)')).toBe(false)
    expect(spotifyError(new Error('SIGNED_OUT'))).toBe('Сессия Spotify закончилась — войдите в аккаунт снова')
    expect(spotifyError('Сетевой сбой')).toBe('Сетевой сбой')
  })

  test('initSpotifySession registers global spotify:browser-returned listener so unmounted views do not miss return', async () => {
    const tauri = await import('../lib/tauri')
    const { initSpotifySession } = await import('./session')
    const { EV } = await import('../lib/events')
    const { useSpotifyBrowserAccount } = await import('./SpotifyBrowserAccount')

    const handlers = new Map<string, (e: { payload: unknown }) => void>()
    vi.mocked(tauri.listen).mockImplementation(async (event, cb) => {
      handlers.set(event, cb as (e: { payload: unknown }) => void)
      return () => {}
    })

    await initSpotifySession()
    expect(handlers.has(EV.spotifyBrowserReturned)).toBe(true)
    expect(handlers.has('spotify:page')).toBe(true)

    useSpotifyBrowserAccount.setState({ busy: 'connect', returned: false })
    useSpotifySession.setState({ phase: 'signed-out', browserPending: true, browserReturned: false })
    handlers.get(EV.spotifyBrowserReturned)!({ payload: null })
    expect(useSpotifyBrowserAccount.getState().returned).toBe(true)
    expect(useSpotifySession.getState().browserReturned).toBe(true)
    handlers.get(EV.spotifyBrowserReturned)!({ payload: false })
    expect(useSpotifySession.getState().browserReturned).toBe(false)
    handlers.get(EV.spotifyBrowserReturned)!({ payload: true })
    expect(useSpotifySession.getState().browserReturned).toBe(true)

    // Premature spotify:page events while browserPending must NOT trigger background refreshes.
    const invokesWhilePending = h.invokes.length
    handlers.get('spotify:page')!({ payload: null })
    expect(h.invokes.length).toBe(invokesWhilePending)

    useSpotifyBrowserAccount.setState({ busy: null, returned: false })
    useSpotifySession.setState({ browserPending: false, browserReturned: false })
  })

  test('loginInBrowser completes isolated browser login, refreshes verified Spotify player profile, and supports cancellation', async () => {
    useSpotifySession.setState({ phase: 'signed-out', disconnected: true })
    let resolveLogin!: (v: { authenticated: boolean }) => void
    h.browserLoginHandler = () => new Promise((resolve) => { resolveLogin = resolve })

    const pending = useSpotifySession.getState().loginInBrowser()
    expect(useSpotifySession.getState()).toMatchObject({
      phase: 'signed-out',
      browserPending: true,
      browserReturned: false,
      disconnected: false,
    })
    expect(h.invokes).toContainEqual({ cmd: 'spotify_status', args: { request: { kind: 'browser_login' } } })

    h.statusReply = { open: true, phase: 'ready', account: 'in', accountSource: 'page' }
    h.meReply = { id: 'sp_ext_user', name: 'Дмитрий', avatar: 'https://i.scdn.co/image/123' }
    resolveLogin({ authenticated: true })
    await pending

    expect(useSpotifySession.getState()).toMatchObject({
      phase: 'signed-in',
      browserPending: false,
      browserReturned: false,
      user: { id: 'sp_ext_user', name: 'Дмитрий' },
    })

    // Cancellation path:
    useSpotifySession.setState({ phase: 'signed-out', user: null, browserPending: false, browserReturned: false })
    let resolveCancelled!: (v: { authenticated: boolean }) => void
    h.browserLoginHandler = () => new Promise((resolve) => { resolveCancelled = resolve })
    const cancelAttempt = useSpotifySession.getState().loginInBrowser()
    await useSpotifySession.getState().cancelBrowserLogin()
    expect(h.invokes).toContainEqual({ cmd: 'spotify_status', args: { request: { kind: 'browser_cancel' } } })
    resolveCancelled({ authenticated: true })
    await cancelAttempt
    expect(useSpotifySession.getState()).toMatchObject({
      phase: 'signed-out',
      user: null,
      browserPending: false,
      browserReturned: false,
    })
  })

  test('loginInBrowser invalidates stale in-flight refresh errors', async () => {
    // Start a slow refresh that will fail AFTER loginInBrowser() has started.
    useSpotifySession.setState({ phase: 'checking', user: null, error: null, disconnected: false, browserPending: false })
    let rejectStaleRefresh!: (err: Error) => void
    h.statusHandler = () => new Promise((_, reject) => { rejectStaleRefresh = reject })

    const staleRefresh = useSpotifySession.getState().refresh(true)
    await vi.waitFor(() => expect(rejectStaleRefresh).toBeDefined())

    let resolveLogin!: (v: { authenticated: boolean }) => void
    h.browserLoginHandler = () => new Promise((resolve) => { resolveLogin = resolve })
    const loginAttempt = useSpotifySession.getState().loginInBrowser()

    // Stale refresh fails now — must NOT overwrite error while browser login is pending.
    rejectStaleRefresh(new Error('stale startup timeout'))
    await staleRefresh
    expect(useSpotifySession.getState()).toMatchObject({ browserPending: true, error: null })

    resolveLogin({ authenticated: false })
    await loginAttempt
    expect(useSpotifySession.getState()).toMatchObject({ browserPending: false, error: null })
  })

  test('applySpotifyBrowserHandoff manages automatic Google handoff lifecycle and refreshes on success', async () => {
    const { applySpotifyBrowserHandoff } = await import('./session')
    useSpotifySession.setState({
      phase: 'signed-out',
      loginOpen: true,
      loginPending: false,
      browserPending: false,
      browserReturned: false,
      error: null,
      loginGuidance: null,
    })
    applySpotifyBrowserHandoff({ state: 'started' })
    expect(useSpotifySession.getState()).toMatchObject({
      loginOpen: false,
      browserPending: true,
      browserReturned: false,
      error: null,
    })
    expect(useSpotifySession.getState().loginGuidance).toContain('Google')

    h.statusReply = { open: true, phase: 'ready', account: 'in', accountSource: 'page' }
    h.meReply = { id: 'sp_google_user', name: 'Google User' }
    applySpotifyBrowserHandoff({ state: 'done', authenticated: true })
    await vi.waitFor(() => expect(useSpotifySession.getState().phase).toBe('signed-in'))
    expect(useSpotifySession.getState()).toMatchObject({
      phase: 'signed-in',
      browserPending: false,
      browserReturned: false,
      loginGuidance: null,
      user: { id: 'sp_google_user', name: 'Google User' },
    })

    // Error during handoff surfaces cleanly; stale error when not pending is ignored.
    useSpotifySession.setState({ phase: 'signed-out', user: null, browserPending: false, error: null })
    applySpotifyBrowserHandoff({ state: 'error', message: 'stale' })
    expect(useSpotifySession.getState().error).toBeNull()

    applySpotifyBrowserHandoff({ state: 'started' })
    applySpotifyBrowserHandoff({ state: 'error', message: 'Не удалось открыть браузер' })
    expect(useSpotifySession.getState()).toMatchObject({
      browserPending: false,
      loginGuidance: null,
      error: 'Не удалось открыть браузер',
    })
  })
})
