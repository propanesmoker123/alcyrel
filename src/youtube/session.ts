import { create } from 'zustand'
import { queryClient } from '../app/queryClient'
import { invoke, isTauri, listen } from '../lib/tauri'
import type { YtPhase, YtStatus, YtUser } from './types'

interface YtSessionState {
  phase: YtPhase
  user: YtUser | null
  refresh(): Promise<void>
  logout(): Promise<void>
}

export const useYtSession = create<YtSessionState>((set) => ({
  phase: 'checking',
  user: null,
  async refresh() {
    if (!isTauri()) {
      set({ phase: 'signed-out', user: null })
      return
    }
    try {
      const st = await invoke<YtStatus>('yt_status')
      set({ phase: st.state, user: st.user ?? null })
    } catch {
      set({ phase: 'signed-out', user: null })
    }
  },
  async logout() {
    if (isTauri()) {
      await invoke('yt_logout').catch(() => {})
    }
    queryClient.removeQueries({ predicate: (q) => String(q.queryKey[0]).startsWith('yt-') })
    set({ phase: 'signed-out', user: null })
  },
}))

let initialized = false

export async function initYtSession(): Promise<void> {
  if (initialized) return
  initialized = true
  if (!isTauri()) {
    useYtSession.setState({ phase: 'signed-out', user: null })
    return
  }
  await listen<YtStatus>('youtube:status', (e) => {
    if (!e.payload) return
    useYtSession.setState({
      phase: e.payload.state,
      user: e.payload.user ?? null,
    })
  }).catch(() => {})
  await useYtSession.getState().refresh()
}
