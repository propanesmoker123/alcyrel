import { create } from 'zustand'
import { queryClient } from '../app/queryClient'
import { invoke, isTauri, listen } from '../lib/tauri'
import { clearYtCache } from '../lib/warmCache'
import { useYtLocal, ytAccountKey } from './localStore'
import type { YtPhase, YtStatus, YtUser } from './types'

interface YtSessionState {
  phase: YtPhase
  user: YtUser | null
  refresh(): Promise<void>
  logout(): Promise<void>
}

function purgeYtCaches() {
  clearYtCache()
  queryClient.removeQueries({ predicate: (q) => String(q.queryKey[0]).startsWith('yt-') })
}

export function applyYtSessionStatus(state: YtPhase, user: YtUser | null): void {
  const prev = useYtSession.getState()
  const prevAccount = ytAccountKey(prev.phase, prev.user)
  const nextAccount = ytAccountKey(state, user)
  const localSwitched = useYtLocal.getState().syncAccount(nextAccount)
  if (localSwitched || (prevAccount !== null && nextAccount !== null && prevAccount !== nextAccount)) {
    purgeYtCaches()
  }
  useYtSession.setState({ phase: state, user })
}

export const useYtSession = create<YtSessionState>(() => ({
  phase: 'checking',
  user: null,
  async refresh() {
    if (!isTauri()) {
      applyYtSessionStatus('signed-out', null)
      return
    }
    try {
      const st = await invoke<YtStatus>('yt_status')
      applyYtSessionStatus(st.state, st.user ?? null)
    } catch {
      applyYtSessionStatus('signed-out', null)
    }
  },
  async logout() {
    if (isTauri()) {
      await invoke('yt_logout').catch(() => {})
    }
    useYtLocal.getState().clearUserData('guest')
    purgeYtCaches()
    useYtSession.setState({ phase: 'signed-out', user: null })
  },
}))

let initialized = false

export async function initYtSession(): Promise<void> {
  if (initialized) return
  initialized = true
  if (!isTauri()) {
    applyYtSessionStatus('signed-out', null)
    return
  }
  await listen<YtStatus>('youtube:status', (e) => {
    if (!e.payload) return
    applyYtSessionStatus(e.payload.state, e.payload.user ?? null)
  }).catch(() => {})
  await useYtSession.getState().refresh()
}
