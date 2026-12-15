import { create } from 'zustand'
import { EV } from '../lib/events'
import { setVkPhase } from '../lib/sessionPhases'
import { signInNotice as loginError } from '../lib/signInNotice'
import { invoke, isTauri, listen } from '../lib/tauri'
import { clearVkCache, hydrateVkSnapshots, markVkSnapshotsStale, readVkSessionSnapshot, writeVkSessionSnapshot } from '../lib/warmCache'
import * as vk from '../vk/api'
import type { User } from '../vk/models'
import { queryClient } from './queryClient'
import { clearDeletedOwnKeys } from './library'
import { clearRememberedBlocks } from './strips'

type Phase = 'pending' | 'none' | 'ready'

interface SessionState {
  phase: Phase
  user: User | null
  browser: boolean
  browserAvailable: boolean
  browserPending: boolean
  loggingIn: boolean
  /** VK has not handed a token for a while (it asked to wait, or no network); still retrying. */
  busy: boolean
  error: string | null
  loginGuidance: string | null
  login(): Promise<void>
  loginInBrowser(): Promise<void>
  cancelBrowserLogin(): Promise<void>
  /** Forgets VK cookies left by a half-finished login and opens the login page again. */
  resetLogin(): Promise<void>
  refresh(): Promise<void>
  logout(): Promise<void>
}

type SessionStatus = {
  state: Phase
  userId?: number | null
  browser?: boolean
  browserAvailable?: boolean
  user?: User | null
}

let liveReadyConfirmed = false
let sessionEpoch = 0
let loginRequest = 0

function clearVkQueries() {
  clearDeletedOwnKeys()
  clearRememberedBlocks()
  // Only remove VK queries so SoundCloud, Spotify, and wallpaper caches remain intact.
  queryClient.removeQueries({
    predicate: (q) => {
      const k = String(q.queryKey[0] ?? '')
      return !k.startsWith('sc-') && !k.startsWith('sp-') && !k.startsWith('yt-') && k !== 'wallpapers' && k !== 'lyrics'
    },
  })
}

function becomeSignedOut() {
  sessionEpoch++
  liveReadyConfirmed = false
  vk.setMeId(0)
  if (isTauri()) clearVkCache()
  if (useSession.getState().phase === 'ready') clearVkQueries()
  useSession.setState({ phase: 'none', user: null, browser: false, busy: false })
}

export const useSession = create<SessionState>((set, get) => ({
  phase: 'pending',
  user: null,
  browser: false,
  browserAvailable: false,
  browserPending: false,
  loggingIn: false,
  busy: false,
  error: null,
  loginGuidance: null,
  async login() {
    if (get().browserPending) return
    const request = ++loginRequest
    set({ loggingIn: true, error: null, loginGuidance: null })
    try {
      await invoke('session_login')
    } catch (e) {
      if (request === loginRequest) {
        set({ loggingIn: false, busy: false, error: loginError(e, 'Не удалось открыть окно входа VK. Попробуйте ещё раз.') })
      }
    }
  },
  async loginInBrowser() {
    const { phase, browserAvailable, loggingIn, browserPending } = get()
    if (phase === 'ready' || !browserAvailable || loggingIn || browserPending) return
    const request = ++loginRequest
    set({ browserPending: true, error: null, loginGuidance: null })
    try {
      const status = await invoke<SessionStatus>('session_browser_login')
      if (request === loginRequest && status.state === 'ready') {
        await becomeReady(status.userId ?? status.user?.id ?? 0, Boolean(status.browser), status.user ?? null)
      } else if (request === loginRequest) {
        set({ error: 'VK не подтвердил вход. Попробуйте ещё раз.' })
      }
    } catch (e) {
      if (request === loginRequest) set({ error: loginError(e, 'Не удалось завершить вход VK через браузер.') })
    } finally {
      if (request === loginRequest) set({ browserPending: false, loginGuidance: null })
    }
  },
  async cancelBrowserLogin() {
    if (!get().browserPending) return
    const request = ++loginRequest
    try {
      await invoke('session_browser_cancel')
    } catch (e) {
      if (request === loginRequest) set({ error: loginError(e, 'Не удалось отменить вход VK.') })
    } finally {
      if (request === loginRequest) set({ browserPending: false, loginGuidance: null })
    }
  },
  async resetLogin() {
    const request = ++loginRequest
    becomeSignedOut()
    set({ loggingIn: true, browserPending: false, error: null, loginGuidance: null })
    try {
      await invoke('session_logout')
      if (request === loginRequest) await invoke('session_login')
    } catch {
      if (request === loginRequest) set({ loggingIn: false, busy: false, error: 'Не удалось начать вход VK заново. Попробуйте ещё раз.' })
    }
  },
  async logout() {
    const request = ++loginRequest
    becomeSignedOut()
    set({ loggingIn: false, browserPending: false, error: null, loginGuidance: null })
    if (isTauri()) await invoke('session_logout').catch(() => {
      if (request === loginRequest) set({ error: 'Не удалось очистить данные входа VK.' })
    })
  },
  async refresh() {
    if (!isTauri()) return
    try {
      const revision = sessionEpoch
      const status = await invoke<SessionStatus>('session_status')
      if (revision !== sessionEpoch) return
      if (typeof status.browserAvailable === 'boolean') {
        set({ browserAvailable: status.browserAvailable })
      }
      if (status.state === 'ready') {
        await becomeReady(status.userId ?? status.user?.id ?? 0, Boolean(status.browser), status.user ?? null)
      } else if (status.state === 'none') {
        becomeSignedOut()
      }
    } catch {
      /* keep current state */
    }
  },
}))

useSession.subscribe((s) => setVkPhase(s.phase))

/** Synchronously restores last signed-in VK snapshot before first React paint so relaunches feel instant. */
export function hydrateVkWarmState(): void {
  if (!isTauri()) return
  const snap = readVkSessionSnapshot()
  if (!snap?.signedIn || snap.userId <= 0) return
  vk.setMeId(snap.userId)
  hydrateVkSnapshots(queryClient)
  if (useSession.getState().phase === 'pending') {
    useSession.setState({ phase: 'ready', user: snap.user })
  }
}

export function applyVkBrowserReturned(returned?: boolean | null) {
  if (!useSession.getState().browserPending) return
  useSession.setState({ loginGuidance: returned === false ? null : 'Проверяем аккаунт VK…' })
}

function normalizeProfile(user?: User | null): User | null {
  if (!user || typeof user.id !== 'number' || !Number.isFinite(user.id) || user.id <= 0) return null
  if (typeof user.name !== 'string') return null
  const name = user.name.trim()
  if (!name) return null
  const photo = typeof user.photo === 'string' && user.photo.trim() ? user.photo.trim() : undefined
  return photo ? { id: user.id, name, photo } : { id: user.id, name }
}

function sameProfile(a?: User | null, b?: User | null): boolean {
  return Boolean(a && b && a.id === b.id && a.name === b.name && (a.photo ?? undefined) === (b.photo ?? undefined))
}

async function becomeReady(userId: number, browser = false, initialUser?: User | null) {
  const current = useSession.getState()
  const validInitial = normalizeProfile(initialUser)
  const existingId = current.user?.id ?? vk.getMeId()
  const normalizedUserId = Number.isFinite(userId) && userId > 0 ? userId : 0
  const effectiveId = normalizedUserId || validInitial?.id || (existingId > 0 ? existingId : 0)
  if (
    current.phase === 'ready' &&
    liveReadyConfirmed &&
    current.browser === browser &&
    effectiveId > 0 &&
    effectiveId === existingId &&
    (!validInitial || sameProfile(current.user, validInitial))
  ) {
    useSession.setState({ loggingIn: false, browserPending: false, busy: false, error: null, loginGuidance: null })
    return
  }
  const myEpoch = ++sessionEpoch
  loginRequest++
  if (existingId > 0 && effectiveId !== existingId) {
    liveReadyConfirmed = false
    if (isTauri()) clearVkCache()
    clearVkQueries()
    useSession.setState({ user: null })
  }
  if (effectiveId > 0) vk.setMeId(effectiveId)
  useSession.setState((s) => ({
    phase: 'ready',
    browser,
    user: validInitial ?? s.user,
    loggingIn: false,
    browserPending: false,
    busy: false,
    error: null,
    loginGuidance: null,
  }))
  if (isTauri()) {
    if (effectiveId > 0) writeVkSessionSnapshot(true, effectiveId, useSession.getState().user)
    if (!liveReadyConfirmed) {
      liveReadyConfirmed = true
      markVkSnapshotsStale(queryClient)
    }
  }
  if (browser && validInitial) return
  try {
    const user = await vk.getMe()
    if (myEpoch !== sessionEpoch) return
    vk.setMeId(user.id)
    useSession.setState({ user })
    if (isTauri()) writeVkSessionSnapshot(true, user.id, user)
  } catch {
    // profile is cosmetic; playback works without it
  }
}

/** Resolves the initial session and follows later login/logout events. */
export async function initSession() {
  if (!isTauri()) {
    await becomeReady(1000)
    return
  }
  const registrationEpoch = sessionEpoch
  const listeners = await Promise.allSettled([
    listen<{ userId: number; browser?: boolean; user?: User | null }>(EV.sessionReady, (e) => {
      void becomeReady(e.payload.userId, Boolean(e.payload.browser), e.payload.user ?? null)
    }),
    listen<boolean>(EV.sessionBusy, (e) => useSession.setState({ busy: !!e.payload })),
    listen<boolean | null>(EV.sessionBrowserReturned, (e) => applyVkBrowserReturned(e.payload)),
    listen(EV.sessionLoginClosed, () => {
      // A window can finish closing after the user has chosen browser sign-in.
      if (useSession.getState().browserPending) return
      loginRequest++
      useSession.setState({ loggingIn: false, busy: false, loginGuidance: null })
    }),
    listen(EV.sessionLoggedOut, becomeSignedOut),
  ])
  try {
    const status = await invoke<SessionStatus>('session_status')
    if (typeof status.browserAvailable === 'boolean') {
      useSession.setState({ browserAvailable: status.browserAvailable })
    }
    if (registrationEpoch !== sessionEpoch) return
    if (status.state === 'ready') {
      await becomeReady(status.userId ?? status.user?.id ?? 0, Boolean(status.browser), status.user ?? null)
    } else if (status.state === 'none') {
      becomeSignedOut()
    } else if (listeners.some((listener) => listener.status === 'rejected')) {
      throw new Error('VK session events unavailable')
    }
  } catch {
    if (registrationEpoch === sessionEpoch && useSession.getState().phase === 'pending') {
      useSession.setState({ phase: 'none', error: 'Не удалось проверить вход VK. Попробуйте открыть окно входа.' })
    }
  }
}
