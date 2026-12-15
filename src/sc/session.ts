import { create } from 'zustand'
import { queryClient } from '../app/queryClient'
import { EV } from '../lib/events'
import { setScPhase } from '../lib/sessionPhases'
import { signInNotice as loginError } from '../lib/signInNotice'
import { invoke, isTauri, listen } from '../lib/tauri'
import { clearScCache, hydrateScSnapshots, markScSnapshotsStale, readScSessionSnapshot, writeScSessionSnapshot } from '../lib/warmCache'
import { clearPreload } from '../player/preload'
import { serviceOf, type Track } from '../vk/models'
import { setScMeId } from './api'
import type { ScUser } from './normalize'

/** `checking`: a key from the last run is being tried. The key itself never reaches the UI. */
export type ScPhase = 'checking' | 'signed-in' | 'signed-out'

/** What an unplayable SoundCloud row says: its account is wanted, or the track plays only on its site. */
export function unplayableHint(t: Track, phase: ScPhase): string | undefined {
  if (t.playable || serviceOf(t) !== 'sc') return undefined
  return phase === 'signed-out' ? 'Войдите в SoundCloud, чтобы слушать' : 'Доступно только в SoundCloud'
}

interface ScSessionState {
  phase: ScPhase
  user: ScUser | null
  browser: boolean
  browserAvailable: boolean
  browserPending: boolean
  signingIn: boolean
  error: string | null
  loginGuidance: string | null
  login(): Promise<void>
  loginInBrowser(): Promise<void>
  cancelBrowserLogin(): Promise<void>
  refresh(): Promise<void>
  logout(): Promise<void>
}

/** A browser build without Tauri pretends to be signed in to the mock. */
const MOCK_USER: ScUser = { id: 7, name: 'listener', avatar: null, permalink: 'https://soundcloud.com/listener' }
type LoginResult = { message: string; cancelled: boolean }
type ScStatus = { state: ScPhase; user?: ScUser | null; browser?: boolean; browserAvailable?: boolean }

let liveScReadyConfirmed = false
let statusVersion = 0
let loginRequest = 0

function clearAccountData() {
  liveScReadyConfirmed = false
  if (isTauri()) clearScCache()
  setScMeId(0)
  clearPreload()
  queryClient.removeQueries({ predicate: (q) => String(q.queryKey[0]).startsWith('sc-') })
}

export const useScSession = create<ScSessionState>((set, get) => ({
  phase: 'checking',
  user: null,
  browser: false,
  browserAvailable: false,
  browserPending: false,
  signingIn: false,
  error: null,
  loginGuidance: null,
  async login() {
    if (get().browserPending) return
    const request = ++loginRequest
    set((s) => ({ signingIn: true, error: null, loginGuidance: s.signingIn ? s.loginGuidance : null }))
    if (!isTauri()) return applyStatus({ state: 'signed-in', user: MOCK_USER })
    try {
      await invoke('sc_login')
    } catch (e) {
      const msg = loginError(e, 'Не удалось открыть окно входа SoundCloud')
      if (request === loginRequest) set({ signingIn: false, loginGuidance: null, error: msg })
    }
  },
  async loginInBrowser() {
    const { phase, browserAvailable, signingIn, browserPending } = get()
    if (phase !== 'signed-out' || !browserAvailable || signingIn || browserPending) return
    const request = ++loginRequest
    set({ browserPending: true, error: null, loginGuidance: null })
    try {
      const status = await invoke<ScStatus>('sc_browser_login')
      if (request !== loginRequest) return
      if (status.state === 'signed-in' && status.user?.id) applyStatus(status)
      else set({ error: 'SoundCloud не подтвердил вход. Попробуйте ещё раз.' })
    } catch (e) {
      if (request === loginRequest) set({ error: loginError(e, 'Не удалось завершить вход SoundCloud') })
    } finally {
      if (request === loginRequest) set({ browserPending: false, loginGuidance: null })
    }
  },
  async cancelBrowserLogin() {
    if (!get().browserPending) return
    const request = ++loginRequest
    try {
      await invoke('sc_browser_cancel')
    } catch (e) {
      if (request === loginRequest) set({ error: loginError(e, 'Не удалось отменить вход SoundCloud') })
    } finally {
      if (request === loginRequest) set({ browserPending: false, loginGuidance: null })
    }
  },
  async logout() {
    const request = ++loginRequest
    set({ signingIn: false, browserPending: false, error: null, loginGuidance: null })
    applyStatus({ state: 'signed-out' })
    if (isTauri()) await invoke('sc_logout').catch((e) => {
      if (request === loginRequest) set({ error: loginError(e, 'Не удалось очистить данные входа SoundCloud.') })
    })
  },
  async refresh() {
    if (!isTauri()) return
    try {
      const revision = statusVersion
      const status = await invoke<ScStatus>('sc_status')
      if (revision === statusVersion) applyStatus(status)
    } catch {
      /* keep current state */
    }
  },
}))

useScSession.subscribe((s) => setScPhase(s.phase))

/** Synchronously restores last signed-in SoundCloud snapshot before first React paint so relaunches feel instant. */
export function hydrateScWarmState(): void {
  if (!isTauri()) return
  const snap = readScSessionSnapshot()
  if (!snap?.signedIn) return
  if (snap.user?.id) setScMeId(snap.user.id)
  hydrateScSnapshots(queryClient)
  if (useScSession.getState().phase === 'checking') {
    useScSession.setState({ phase: 'signed-in', user: snap.user })
  }
}

export function applyStatus(s: ScStatus) {
  statusVersion++
  const prev = useScSession.getState()
  if (s.state === 'signed-in') {
    loginRequest++
    if (prev.browser !== Boolean(s.browser) || (prev.user && s.user && prev.user.id !== s.user.id)) clearAccountData()
    const finalUser = s.user ?? prev.user
    if (finalUser) setScMeId(finalUser.id, s.browser)
    if (isTauri()) {
      writeScSessionSnapshot(!s.browser, finalUser ?? null)
      if (!liveScReadyConfirmed) {
        liveScReadyConfirmed = true
        markScSnapshotsStale(queryClient)
      }
    }
  }
  if (s.state === 'signed-out') clearAccountData()
  const nextPhase = s.state === 'checking' && isTauri() && prev.phase === 'signed-in' ? 'signed-in' : s.state
  useScSession.setState({
    phase: nextPhase,
    browser: s.state === 'signed-in' && s.browser === true,
    browserAvailable: s.browserAvailable ?? prev.browserAvailable,
    user: s.state === 'signed-out' ? null : (s.user ?? prev.user),
    ...(s.state === 'signed-in' ? { signingIn: false, browserPending: false, error: null, loginGuidance: null } : {}),
  })
}

export function applyLoginFailed(p: LoginResult) {
  const current = useScSession.getState()
  if (current.browserPending || (current.phase === 'signed-in' && !current.signingIn)) return
  loginRequest++
  useScSession.setState({
    signingIn: false,
    error: p.cancelled ? null : loginError(p.message, 'Не получилось войти в SoundCloud'),
    loginGuidance: null,
  })
}

export function applyLoginGuidance({ message }: { message: string }) {
  if (useScSession.getState().signingIn) useScSession.setState({ loginGuidance: loginError(message, 'Завершите вход в открывшемся окне.') })
}

const GOOGLE_HANDOFF_GUIDANCE = 'Google не поддерживает вход во встроенном окне — завершите вход в открывшемся окне браузера. Alcyrel откроется автоматически.'

export type ScBrowserHandoffEvent =
  | { state: 'started' }
  | { state: 'done' }
  | { state: 'error'; message?: string }

export function applyBrowserReturned(returned?: boolean | null) {
  if (!useScSession.getState().browserPending) return
  useScSession.setState({ loginGuidance: returned === false ? null : 'Проверяем аккаунт SoundCloud…' })
}

export function applyBrowserHandoff(event: ScBrowserHandoffEvent) {
  if (event.state === 'started') {
    loginRequest++
    useScSession.setState({
      signingIn: false,
      browserPending: true,
      error: null,
      loginGuidance: GOOGLE_HANDOFF_GUIDANCE,
    })
    return
  }
  if (!useScSession.getState().browserPending) return
  if (event.state === 'error') {
    useScSession.setState({
      browserPending: false,
      loginGuidance: null,
      error: loginError(event.message, 'Не удалось завершить вход SoundCloud'),
    })
    return
  }
  useScSession.setState({ browserPending: false, loginGuidance: null })
}

/** Follows the SoundCloud status Rust reports. Never waited for: VK does not wait for SoundCloud. */
export async function initScSession() {
  if (!isTauri()) return applyStatus({ state: 'signed-in', user: MOCK_USER })
  const versionAtCall = statusVersion
  const listeners = await Promise.allSettled([
    listen<ScStatus>(EV.scStatus, (e) => applyStatus(e.payload)),
    listen<LoginResult>(EV.scLoginFailed, (e) => applyLoginFailed(e.payload)),
    listen<{ message: string }>(EV.scLoginGuidance, (e) => applyLoginGuidance(e.payload)),
    listen<boolean | null>(EV.scBrowserReturned, (e) => applyBrowserReturned(e.payload)),
    listen<ScBrowserHandoffEvent>(EV.scBrowserHandoff, (e) => {
      if (e?.payload) applyBrowserHandoff(e.payload)
    }),
  ])
  try {
    const initial = await invoke<ScStatus>('sc_status')
    if (typeof initial.browserAvailable === 'boolean') {
      useScSession.setState({ browserAvailable: initial.browserAvailable })
    }
    if (statusVersion !== versionAtCall) return
    if (initial.state === 'checking' && listeners.some((listener) => listener.status === 'rejected')) throw new Error('SoundCloud session events unavailable')
    applyStatus(initial)
  } catch {
    if (statusVersion === versionAtCall && useScSession.getState().phase === 'checking') {
      applyStatus({ state: 'signed-out' })
      useScSession.setState({ error: 'Не удалось проверить вход SoundCloud. Попробуйте открыть окно входа.' })
    }
  }
}
