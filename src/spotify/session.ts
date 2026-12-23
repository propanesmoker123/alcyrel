import { create } from 'zustand'
import { queryClient } from '../app/queryClient'
import { EV } from '../lib/events'
import { saveJSON } from '../lib/persist'
import { setSpotifyPhase } from '../lib/sessionPhases'
import { invoke, isTauri, listen } from '../lib/tauri'
import { getMe, type SpotifyUser } from './api'
import { applySpotifyBrowserReturned } from './SpotifyBrowserAccount'
import {
  clearSpotifyCache,
  hydrateSpotifySnapshots,
  readSpotifySessionSnapshot,
  writeSpotifySessionSnapshot,
} from './cache'
import { resetSpotifyMixSession } from './mix'
import { DEFAULT_SPOTIFY_RUNTIME, isSpotifySignedOut, readSpotifyStatus, SPOTIFY_FILTER_KEY } from './status'

export type SpotifyPhase = 'checking' | 'signed-in' | 'signed-out'

interface SpotifySessionState {
  phase: SpotifyPhase
  user: SpotifyUser | null
  filterEnabled: boolean
  loginOpen: boolean
  loginPending: boolean
  browserPending: boolean
  browserReturned: boolean
  loginGuidance: string | null
  loggingOut: boolean
  disconnected: boolean
  logoutFailed: boolean
  error: string | null
  regionBlocked: boolean
  drm: boolean | null
  patchedCount: number
  toggleFilter(): Promise<void>
  login(): Promise<void>
  loginInBrowser(): Promise<void>
  cancelBrowserLogin(): Promise<void>
  refresh(init?: boolean, clearDisconnected?: boolean): Promise<void>
  logout(): Promise<void>
}

const DESKTOP_ONLY = 'Подключение Spotify доступно в настольном приложении Alcyrel'
const CHECK_FAILED = 'Spotify пока не ответил. Повторите проверку подключения.'
const LOGOUT_FAILED = 'Не удалось завершить выход из Spotify. Повторите выход.'
const LOGIN_FAILED = 'Не удалось открыть окно Spotify. Попробуйте ещё раз.'
const BROWSER_LOGIN_FAILED = 'Не удалось завершить вход Spotify через браузер.'
const BROWSER_CANCEL_FAILED = 'Не удалось отменить вход Spotify.'
const GOOGLE_HANDOFF_GUIDANCE = 'Google не поддерживает вход во встроенном окне — завершите вход в открывшемся окне браузера. Alcyrel откроется автоматически.'
const SPOTIFY_QUERIES = { predicate: (q: { queryKey: readonly unknown[] }) => String(q.queryKey[0]).startsWith('sp-') }

export type SpotifyBrowserHandoffEvent =
  | { state: 'started' }
  | { state: 'done'; authenticated?: boolean }
  | { state: 'error'; message?: string }

const realProfile = (user: SpotifyUser | null | undefined) => user && user.id !== 'spotify_user' ? user : null

function clearSpotifySessionData() {
  clearSpotifyCache()
  resetSpotifyMixSession()
  queryClient.removeQueries(SPOTIFY_QUERIES)
}

let sessionEpoch = 0
let browserLoginRequest = 0
let refreshInFlight: { epoch: number; init: boolean; promise: Promise<void> } | null = null
const profileRetryTimers = new Set<ReturnType<typeof setTimeout>>()

function clearProfileRetries() {
  for (const t of profileRetryTimers) clearTimeout(t)
  profileRetryTimers.clear()
}

export const useSpotifySession = create<SpotifySessionState>((set, get) => ({
  phase: 'checking',
  user: null,
  filterEnabled: DEFAULT_SPOTIFY_RUNTIME.enabled,
  loginOpen: false,
  loginPending: false,
  browserPending: false,
  browserReturned: false,
  loginGuidance: null,
  loggingOut: false,
  disconnected: false,
  logoutFailed: false,
  error: null,
  regionBlocked: false,
  drm: null,
  patchedCount: 0,

  async refresh(init = false, clearDisconnected = false) {
    if (!isTauri()) {
      set({ phase: 'signed-out', user: null, error: DESKTOP_ONLY })
      return
    }
    if (clearDisconnected && get().disconnected) {
      sessionEpoch++
      refreshInFlight = null
      set({ disconnected: false, logoutFailed: false, error: null })
    }
    if (get().disconnected) return
    const myEpoch = sessionEpoch
    if (refreshInFlight?.epoch === myEpoch) {
      if (!init || refreshInFlight.init) return refreshInFlight.promise
      await refreshInFlight.promise
      if (myEpoch === sessionEpoch) return get().refresh(true)
      return
    }
    const run = (async () => {
      try {
        const raw = await invoke<unknown>('spotify_status', init ? { request: { kind: 'init' } } : undefined)
        if (myEpoch !== sessionEpoch) return
        const st = readSpotifyStatus(raw, get().filterEnabled)
        const regionBlocked = st.phase === 'region'
        const confirmedByPage = st.phase === 'ready' && st.account === 'in' && st.accountSource === 'page'
        let signedOut = st.account === 'out' || regionBlocked || st.phase === 'login'
        let me: SpotifyUser | null = null
        if (st.phase === 'ready' && !signedOut) {
          try {
            me = await getMe(init)
          } catch (meErr) {
            signedOut = isSpotifySignedOut(meErr)
          }
        }
        if (myEpoch !== sessionEpoch) return

        const confirmedByCookieMe =
          st.phase === 'ready' &&
          st.account === 'in' &&
          st.accountSource === 'cookie' &&
          Boolean(me && me.id === 'spotify_user')
        const previous = get()
        const wasSignedIn = previous.phase === 'signed-in'
        const status = {
          filterEnabled: st.enabled,
          loginOpen: st.loginOpen,
          loginGuidance: st.loginOpen ? previous.loginGuidance : null,
          regionBlocked,
          drm: st.drm,
          patchedCount: st.patchedCount,
        }
        if (!signedOut && (realProfile(me) || confirmedByPage || confirmedByCookieMe)) {
          const finalUser = realProfile(me) ?? realProfile(previous.user) ?? me ?? { id: 'spotify_user', name: 'Spotify' }
          const userId = realProfile(finalUser)?.id
          const previousId = realProfile(previous.user)?.id
          const savedId = readSpotifySessionSnapshot()?.user?.id
          if (previousId ? userId !== previousId : savedId && savedId !== userId) {
            clearSpotifySessionData()
          } else if (userId && !previousId && savedId === userId) {
            hydrateSpotifySnapshots(queryClient)
          }
          if (userId) writeSpotifySessionSnapshot(true, finalUser)
          set({
            ...status,
            phase: 'signed-in',
            user: finalUser,
            browserPending: false,
            browserReturned: false,
            error: null,
            loginGuidance: null,
          })
          if (!wasSignedIn || (previousId && userId !== previousId)) {
            void queryClient.invalidateQueries(SPOTIFY_QUERIES)
          }
          clearProfileRetries()
          if (!userId) {
            for (const delayMs of [1800, 4500]) {
              const t = setTimeout(() => {
                profileRetryTimers.delete(t)
                if (myEpoch !== sessionEpoch || get().phase !== 'signed-in' || realProfile(get().user)) return
                void getMe().then((me) => {
                  const profile = realProfile(me)
                  if (myEpoch !== sessionEpoch || get().phase !== 'signed-in' || !profile) return
                  writeSpotifySessionSnapshot(true, profile)
                  set({ user: profile })
                }).catch(() => {})
              }, delayMs)
              profileRetryTimers.add(t)
            }
          }
        } else if (st.phase === 'loading' && previous.phase === 'checking') {
          set({ ...status, ...(init ? { error: CHECK_FAILED } : {}) })
        } else if (signedOut || !wasSignedIn) {
          clearProfileRetries()
          if (signedOut) clearSpotifySessionData()
          set({
            ...status,
            phase: 'signed-out',
            user: null,
          })
        } else {
          set(status)
        }
      } catch (e) {
        if (myEpoch !== sessionEpoch) return
        set({
          error: typeof e === 'string' ? e : e instanceof Error ? e.message : CHECK_FAILED,
        })
      }
    })().finally(() => {
      if (refreshInFlight?.promise === run) refreshInFlight = null
    })
    refreshInFlight = { epoch: myEpoch, init, promise: run }
    return run
  },

  async login() {
    const previous = get()
    if (!isTauri()) {
      set({ error: DESKTOP_ONLY })
      return
    }
    if (previous.loginPending || previous.browserPending || previous.loggingOut || previous.logoutFailed || previous.phase === 'signed-in') return
    const myEpoch = ++sessionEpoch
    set({
      disconnected: false,
      loginPending: true,
      error: null,
      loginGuidance: previous.loginOpen ? previous.loginGuidance : null,
    })
    try {
      const { loginOpen } = await invoke<{ loginOpen: boolean }>('spotify_status', { request: { kind: 'login_start' } })
      if (myEpoch === sessionEpoch) {
        set({ loginOpen, loginPending: false })
        await get().refresh()
      }
    } catch (e) {
      if (myEpoch === sessionEpoch) set({ error: typeof e === 'string' && e.trim() ? e : LOGIN_FAILED })
    } finally {
      if (myEpoch === sessionEpoch) set({ loginPending: false })
    }
  },

  async loginInBrowser() {
    const previous = get()
    if (!isTauri()) {
      set({ error: DESKTOP_ONLY })
      return
    }
    if (previous.loginOpen || previous.loginPending || previous.browserPending || previous.loggingOut || previous.logoutFailed || previous.phase === 'signed-in') return
    sessionEpoch++
    refreshInFlight = null
    const request = ++browserLoginRequest
    set({
      disconnected: false,
      browserPending: true,
      browserReturned: false,
      error: null,
      loginGuidance: null,
    })
    try {
      const res = await invoke<{ authenticated?: boolean }>('spotify_status', { request: { kind: 'browser_login' } })
      if (request === browserLoginRequest && res?.authenticated) {
        await get().refresh(true)
      }
    } catch (e) {
      if (request === browserLoginRequest) {
        set({ error: typeof e === 'string' && e.trim() ? e : e instanceof Error && e.message.trim() ? e.message : BROWSER_LOGIN_FAILED })
      }
    } finally {
      if (request === browserLoginRequest) set({ browserPending: false, browserReturned: false, loginGuidance: null })
    }
  },

  async cancelBrowserLogin() {
    if (!get().browserPending) return
    const request = ++browserLoginRequest
    try {
      if (isTauri()) await invoke('spotify_status', { request: { kind: 'browser_cancel' } })
    } catch (e) {
      if (request === browserLoginRequest) {
        set({ error: typeof e === 'string' && e.trim() ? e : BROWSER_CANCEL_FAILED })
      }
    } finally {
      if (request === browserLoginRequest) set({ browserPending: false, browserReturned: false, loginGuidance: null })
    }
  },

  async toggleFilter() {
    const next = !get().filterEnabled
    set({ filterEnabled: next })
    void saveJSON(SPOTIFY_FILTER_KEY, next)
    if (isTauri()) {
      await invoke('spotify_filter', { enabled: next }).catch(() => {})
    }
  },

  async logout() {
    const myEpoch = ++sessionEpoch
    browserLoginRequest++
    refreshInFlight = null
    clearProfileRetries()
    clearSpotifySessionData()
    set({
      phase: 'signed-out', user: null, disconnected: true, loggingOut: true, logoutFailed: false, error: null,
      loginOpen: false, loginPending: false, browserPending: false, browserReturned: false, loginGuidance: null,
    })
    if (typeof Audio !== 'undefined') {
      try {
        const [{ usePlayer }, { releaseSpotifyPlayback }] = await Promise.all([
          import('../player/store'),
          import('./runtime'),
        ])
        if (usePlayer.getState().current?.service === 'spotify') {
          usePlayer.getState().pause()
        }
        releaseSpotifyPlayback()
      } catch {
        /* ignore if player runtime is unavailable */
      }
    }
    try {
      if (isTauri()) await invoke('spotify_status', { request: { kind: 'logout' } })
    } catch (e) {
      if (myEpoch === sessionEpoch) set({ logoutFailed: true, error: typeof e === 'string' ? e : LOGOUT_FAILED })
    } finally {
      if (myEpoch === sessionEpoch) set({ loggingOut: false })
    }
  },
}))

useSpotifySession.subscribe((s) => setSpotifyPhase(s.phase))

export function applySpotifyBrowserHandoff(event: SpotifyBrowserHandoffEvent) {
  if (event.state === 'started') {
    sessionEpoch++
    browserLoginRequest++
    refreshInFlight = null
    useSpotifySession.setState({
      disconnected: false,
      loginOpen: false,
      loginPending: false,
      browserPending: true,
      browserReturned: false,
      error: null,
      loginGuidance: GOOGLE_HANDOFF_GUIDANCE,
    })
    return
  }
  if (!useSpotifySession.getState().browserPending) return
  if (event.state === 'error') {
    useSpotifySession.setState({
      browserPending: false,
      browserReturned: false,
      loginGuidance: null,
      error: event.message?.trim() || BROWSER_LOGIN_FAILED,
    })
    return
  }
  useSpotifySession.setState({
    browserPending: false,
    browserReturned: false,
    loginGuidance: null,
  })
  if (event.authenticated) {
    void useSpotifySession.getState().refresh(true)
  }
}

let initialized = false

export async function initSpotifySession() {
  if (initialized) return
  initialized = true
  if (!isTauri()) {
    useSpotifySession.setState({ phase: 'signed-out', user: null, error: DESKTOP_ONLY })
    return
  }
  useSpotifySession.setState({ filterEnabled: true })
  await invoke('spotify_filter', { enabled: true }).catch(() => {})

  await Promise.allSettled([
    listen('spotify:page', () => {
      if (useSpotifySession.getState().browserPending) return
      const pending = refreshInFlight?.promise
      if (pending) void pending.then(() => useSpotifySession.getState().refresh(false))
      else void useSpotifySession.getState().refresh(false)
    }),
    listen<string>('spotify:login-help', ({ payload }) => {
      const state = useSpotifySession.getState()
      if (state.loginOpen || state.loginPending) useSpotifySession.setState({ loginGuidance: payload })
    }),
    listen<boolean | null>(EV.spotifyBrowserReturned, (e) => {
      const active = e?.payload !== false
      if (active) applySpotifyBrowserReturned()
      if (useSpotifySession.getState().browserPending) {
        useSpotifySession.setState({ browserReturned: active })
      }
    }),
    listen<SpotifyBrowserHandoffEvent>(EV.spotifyBrowserHandoff, (e) => {
      if (e?.payload) applySpotifyBrowserHandoff(e.payload)
    }),
  ])

  await useSpotifySession.getState().refresh(true)
}
