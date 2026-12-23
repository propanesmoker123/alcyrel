import { create } from 'zustand'
import { journal } from '../lib/journal'
import { invoke, isTauri } from '../lib/tauri'

export type NowPlayingTab = 'queue' | 'lyrics'

const TAB_STORAGE_KEY = 'nocturne:np-tab'
const VIDEO_THEATER_STORAGE_KEY = 'nocturne:yt-theater'

function loadInitialTab(): NowPlayingTab {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(TAB_STORAGE_KEY) === 'lyrics' ? 'lyrics' : 'queue'
  } catch {
    return 'queue'
  }
}

function persistTab(tab: NowPlayingTab): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(TAB_STORAGE_KEY, tab)
  } catch {
    /* ignore storage errors */
  }
}

export function loadInitialVideoTheater(): boolean {
  try {
    return typeof localStorage === 'undefined' || localStorage.getItem(VIDEO_THEATER_STORAGE_KEY) !== '0'
  } catch {
    return true
  }
}

function persistVideoTheater(enabled: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(VIDEO_THEATER_STORAGE_KEY, enabled ? '1' : '0')
    }
  } catch {
    /* ignore storage errors */
  }
}

const VIDEO_SIDE_EXPANDED_KEY = 'nocturne:yt-side-expanded'

function loadInitialSideExpanded(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(VIDEO_SIDE_EXPANDED_KEY) === '1'
  } catch {
    return false
  }
}

function persistSideExpanded(enabled: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(VIDEO_SIDE_EXPANDED_KEY, enabled ? '1' : '0')
  } catch {
    /* ignore storage errors */
  }
}

async function changeFullscreen(next: boolean | null): Promise<boolean | undefined> {
  if (isTauri()) {
    try {
      return await invoke<boolean>('window_fullscreen', { fullscreen: next })
    } catch (e) {
      journal('app', `window_fullscreen error: ${e instanceof Error ? e.message : String(e)}`)
      return undefined
    }
  }
  if (typeof document === 'undefined') return undefined
  const active = Boolean(document.fullscreenElement)
  try {
    const target = next ?? !active
    if (target && !active) await document.documentElement.requestFullscreen()
    else if (!target && active) await document.exitFullscreen()
  } catch {
    // Read the browser's state below even if the request was rejected.
  }
  return Boolean(document.fullscreenElement)
}

interface UiState {
  nowPlaying: boolean
  tab: NowPlayingTab
  sideOpen: boolean
  fullscreen: boolean
  fullscreenPending: boolean
  videoTheater: boolean
  setTab(tab: NowPlayingTab): void
  setSideOpen(open: boolean): void
  openNowPlaying(tab?: NowPlayingTab): void
  closeNowPlaying(): void
  toggleNowPlaying(tab?: NowPlayingTab): void
  setFullscreen(next: boolean): Promise<void>
  toggleFullscreen(): Promise<void>
  setVideoTheater(next: boolean): void
  toggleVideoTheater(): void
  videoSideExpanded: boolean
  toggleVideoSideExpanded(): void
}

export const useUi = create<UiState>((set, get) => ({
  nowPlaying: false,
  tab: loadInitialTab(),
  sideOpen: false,
  fullscreen: false,
  fullscreenPending: false,
  videoTheater: loadInitialVideoTheater(),
  videoSideExpanded: loadInitialSideExpanded(),
  toggleVideoSideExpanded: () => {
    const next = !get().videoSideExpanded
    persistSideExpanded(next)
    set({ videoSideExpanded: next })
  },
  setTab: (tab) => {
    persistTab(tab)
    set({ tab })
  },
  setSideOpen: (sideOpen) => set({ sideOpen }),
  openNowPlaying: (tab) => {
    const nextTab = tab ?? get().tab
    if (tab) persistTab(nextTab)
    set({ nowPlaying: true, tab: nextTab, sideOpen: Boolean(tab) })
  },
  closeNowPlaying: () => {
    if (get().fullscreen) void get().setFullscreen(false)
    set({ nowPlaying: false, sideOpen: false })
  },
  toggleNowPlaying: (tab) => {
    const { nowPlaying, tab: cur } = get()
    if (nowPlaying && (!tab || tab === cur)) get().closeNowPlaying()
    else {
      const nextTab = tab ?? cur
      if (tab) persistTab(nextTab)
      set({ nowPlaying: true, tab: nextTab, sideOpen: Boolean(tab) })
    }
  },
  async setFullscreen(next) {
    const prev = get().fullscreen
    set({ fullscreen: next, fullscreenPending: true })
    try {
      const active = await changeFullscreen(next)
      set({ fullscreen: active ?? prev, fullscreenPending: false })
    } catch {
      set({ fullscreen: prev, fullscreenPending: false })
    }
  },
  async toggleFullscreen() {
    const prev = get().fullscreen
    const target = !prev
    set({ fullscreen: target, fullscreenPending: true })
    try {
      const active = await changeFullscreen(target)
      set({ fullscreen: active ?? prev, fullscreenPending: false })
    } catch {
      set({ fullscreen: prev, fullscreenPending: false })
    }
  },
  setVideoTheater: (videoTheater) => {
    persistVideoTheater(videoTheater)
    set({ videoTheater })
  },
  toggleVideoTheater: () => {
    const next = !get().videoTheater
    persistVideoTheater(next)
    set({ videoTheater: next })
  },
}))
