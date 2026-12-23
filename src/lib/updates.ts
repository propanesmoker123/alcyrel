import { create } from 'zustand'
import type { Update } from '@tauri-apps/plugin-updater'
import { compareSemver, releaseVersion } from './releaseVersion'
import { loadJSON, saveJSON } from './persist'
import { journal } from './journal'
import { rememberWhatsNew } from './whatsNew'
import { isTauri } from './tauri'

/** A new version shows up within half an hour while the app runs (latest.json is a tiny static file). */
export const CHECK_EVERY_MS = 30 * 60_000
/** Bringing the window back checks too, unless a check just ran. */
export const ON_RETURN_MS = 5 * 60_000

export function shouldCheck(last: number | null, now: number, gap = CHECK_EVERY_MS): boolean {
  return last === null || now - last >= gap
}

type Phase = 'idle' | 'checking' | 'none' | 'available' | 'downloading' | 'error'

interface UpdateState {
  phase: Phase
  version?: string
  notes?: string
  progress: number
  error?: string
  /** Last technical error captured during check/download/install (shown in Diagnostics). */
  lastErrorDetail?: string
  /** `gap`: how long since the last check before an automatic one runs again. */
  check(manual?: boolean, gap?: number): Promise<void>
  /** Only hides the banner for this exact release, never the manual update action. */
  dismissed: boolean
  dismiss(): Promise<void>
  install(): Promise<void>
}

const DISMISSED = 'update-dismissed'
const empty = { version: undefined, notes: undefined, progress: 0, dismissed: false, error: undefined }
let lastCheck: number | null = null
let checking: Promise<void> | null = null
let checkManual = false
let revision = 0

async function latest(): Promise<Update | null> {
  const { check } = await import('@tauri-apps/plugin-updater')
  const update = await check()
  if (!update) return null
  const order = compareSemver(update.version, update.currentVersion)
  if (order > 0) return update
  await update.close().catch(() => {})
  if (!Number.isFinite(order)) throw new Error('Invalid release version')
  return null
}

export const useUpdates = create<UpdateState>((set, get) => ({
  ...empty,
  phase: 'idle',
  async dismiss() {
    const { phase, version } = get()
    if (phase !== 'available' || !version) return
    set({ dismissed: true })
    await saveJSON(DISMISSED, version)
  },
  async check(manual = false, gap = CHECK_EVERY_MS) {
    if (!isTauri() || get().phase === 'downloading') return
    if (checking) {
      if (manual) {
        checkManual = true
        if (get().phase !== 'available') set({ ...empty, phase: 'checking' })
      }
      return checking
    }
    if (!manual && !shouldCheck(lastCheck, Date.now(), gap)) return
    lastCheck = Date.now()
    checkManual = manual
    const id = ++revision
    const offered = get().phase === 'available'
    if (manual && !offered) set({ ...empty, phase: 'checking' })
    checking = (async () => {
      let update: Update | null = null
      try {
        update = await latest()
        if (id !== revision) return
        // A successful empty response withdraws an offer. A network error does not.
        if (!update) {
          set({ ...empty, phase: 'none' })
          return
        }
        const version = releaseVersion(update.version)!
        const hidden = await loadJSON<string>(DISMISSED)
        if (id !== revision) return
        const same = version === get().version
        if (!same) journal('update', 'available: ' + version)
        const dismissed = (same && get().dismissed) || releaseVersion(hidden) === version
        set({ ...empty, phase: 'available', version, notes: update.body, dismissed, lastErrorDetail: undefined })
      } catch (err) {
        if (id !== revision) return
        const detail = err instanceof Error ? err.message : String(err || 'unknown error')
        journal('update', `check failed: ${detail}`)
        if (checkManual && !offered) {
          set({ ...empty, phase: 'error', error: 'Не удалось проверить обновления. Повторите позже.', lastErrorDetail: detail })
        } else {
          set({ lastErrorDetail: detail })
        }
      } finally {
        await update?.close().catch(() => {})
        checking = null
        checkManual = false
      }
    })()
    return checking
  },
  async install() {
    const cur = get()
    if (!isTauri() || (cur.phase !== 'available' && !(cur.phase === 'error' && cur.version))) return
    ++revision // A background response can no longer change the installation state.
    const prevVersion = cur.version
    const prevNotes = cur.notes
    set({ phase: 'downloading', progress: 0, dismissed: false, error: undefined })
    let update: Update | null = null
    let marked = false
    let installed = false
    try {
      // Never install a stale resource after a release has been withdrawn.
      update = await latest()
      if (!update) {
        set({ ...empty, phase: 'none', lastErrorDetail: undefined })
        return
      }
      const version = releaseVersion(update.version)!
      set({ version, notes: update.body })
      let total = 0
      let done = 0
      await update.download((e) => {
        if (e.event === 'Started') total = e.data.contentLength ?? 0
        if (e.event === 'Progress') {
          done += e.data.chunkLength
          if (total) set({ progress: Math.min(1, done / total) })
        }
      })
      // The plugin verifies the download. On Windows install() can exit the process immediately.
      await rememberWhatsNew(version, update.body)
      marked = true
      await update.install()
      installed = true
      const { relaunch } = await import('@tauri-apps/plugin-process')
      await relaunch()
    } catch (err) {
      if (marked && !installed) await rememberWhatsNew('', undefined).catch(() => {})
      const detail = err instanceof Error ? err.message : String(err || 'unknown error')
      journal('update', `${installed ? 'restart' : 'install'} failed: ${detail}`)
      const error = installed
        ? 'Обновление установлено. Перезапустите Alcyrel вручную.'
        : 'Не удалось обновить Alcyrel. Нажмите «Повторить» или проверьте сеть.'
      set({
        ...empty,
        version: get().version ?? prevVersion,
        notes: get().notes ?? prevNotes,
        phase: 'error',
        error,
        lastErrorDetail: detail,
      })
    } finally {
      await update?.close().catch(() => {})
    }
  },
}))

let checksStarted = false

/** Checks shortly after start, every half hour, and when the window comes back from the tray. */
export function startUpdateChecks() {
  if (!isTauri() || checksStarted) return
  checksStarted = true
  const check = (gap?: number) => void useUpdates.getState().check(false, gap)
  setTimeout(() => check(), 8000)
  setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    check()
  }, 5 * 60_000)
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && check(ON_RETURN_MS))
  window.addEventListener('focus', () => check(ON_RETURN_MS))
}
