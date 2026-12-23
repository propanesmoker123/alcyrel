import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, describe, expect, test } from 'vitest'
import { loadInitialVideoTheater, useUi } from './ui'

describe('useUi nowPlaying tab memory', () => {
  beforeEach(() => {
    useUi.setState({ nowPlaying: false, tab: 'queue', sideOpen: false })
  })

  test('remembers the lyrics tab across closing and reopening NowPlaying without forcing queue', () => {
    useUi.getState().openNowPlaying()
    useUi.getState().setTab('lyrics')
    useUi.getState().closeNowPlaying()

    expect(useUi.getState().nowPlaying).toBe(false)
    expect(useUi.getState().tab).toBe('lyrics')

    useUi.getState().toggleNowPlaying()
    expect(useUi.getState().nowPlaying).toBe(true)
    expect(useUi.getState().tab).toBe('lyrics')
  })

  test('remembers queue once switched back before closing', () => {
    useUi.getState().setTab('lyrics')
    useUi.getState().setTab('queue')
    useUi.getState().closeNowPlaying()
    useUi.getState().toggleNowPlaying()

    expect(useUi.getState().nowPlaying).toBe(true)
    expect(useUi.getState().tab).toBe('queue')
  })

  test('opening with explicit tab forces the requested tab and opens the side panel on first click', () => {
    useUi.getState().setTab('lyrics')
    useUi.getState().closeNowPlaying()

    useUi.getState().toggleNowPlaying('queue')
    expect(useUi.getState().nowPlaying).toBe(true)
    expect(useUi.getState().tab).toBe('queue')
    expect(useUi.getState().sideOpen).toBe(true)

    useUi.getState().closeNowPlaying()
    expect(useUi.getState().sideOpen).toBe(false)

    useUi.getState().toggleNowPlaying('lyrics')
    expect(useUi.getState().nowPlaying).toBe(true)
    expect(useUi.getState().tab).toBe('lyrics')
    expect(useUi.getState().sideOpen).toBe(true)
  })

  test('closing NowPlaying via closeNowPlaying or toggleNowPlaying exits fullscreen', () => {
    useUi.setState({ nowPlaying: true, tab: 'lyrics', sideOpen: true, fullscreen: true })
    useUi.getState().toggleNowPlaying('lyrics')
    expect(useUi.getState().nowPlaying).toBe(false)
    expect(useUi.getState().fullscreen).toBe(false)
  })

  test('defaults YouTube videoTheater to true and persists user toggle across restarts', () => {
    const store = new Map<string, string>()
    const prevStorage = globalThis.localStorage
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v)
        },
        removeItem: (k: string) => {
          store.delete(k)
        },
      },
    })
    try {
      expect(loadInitialVideoTheater()).toBe(true)
      useUi.setState({ videoTheater: true })

      useUi.getState().toggleVideoTheater()
      expect(useUi.getState().videoTheater).toBe(false)
      expect(store.get('nocturne:yt-theater')).toBe('0')
      expect(loadInitialVideoTheater()).toBe(false)

      useUi.getState().setVideoTheater(true)
      expect(useUi.getState().videoTheater).toBe(true)
      expect(store.get('nocturne:yt-theater')).toBe('1')
      expect(loadInitialVideoTheater()).toBe(true)
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevStorage })
    }
  })

  test('toggles and persists the expanded theater side panel', () => {
    const store = new Map<string, string>()
    const prevStorage = globalThis.localStorage
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v)
        },
        removeItem: (k: string) => {
          store.delete(k)
        },
      },
    })
    try {
      useUi.setState({ videoSideExpanded: false })
      useUi.getState().toggleVideoSideExpanded()
      expect(useUi.getState().videoSideExpanded).toBe(true)
      expect(store.get('nocturne:yt-side-expanded')).toBe('1')
      useUi.getState().toggleVideoSideExpanded()
      expect(useUi.getState().videoSideExpanded).toBe(false)
      expect(store.get('nocturne:yt-side-expanded')).toBe('0')
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: prevStorage })
    }
  })

  test('does not expose Tauri drag regions in F11 fullscreen on any main-window header', () => {
    for (const file of ['Titlebar', 'Sidebar', 'ServiceRail', 'NowPlaying', '../pages/Login']) {
      const source = readFileSync(resolve(import.meta.dirname, file + '.tsx'), 'utf8')
      const regions = source.match(/data-tauri-drag-region[^>\n]*/g) ?? []
      expect(regions.length, file).toBeGreaterThan(0)
      for (const region of regions) expect(region, file).toMatch(/^data-tauri-drag-region=\{fullscreen \? undefined : true\}/)
    }
  })

  test('keeps the top NowPlaying drag bar interactive in YouTube theater mode', () => {
    const css = readFileSync(resolve(import.meta.dirname, 'NowPlaying.module.css'), 'utf8')
    const tsx = readFileSync(resolve(import.meta.dirname, 'NowPlaying.tsx'), 'utf8')
    expect(tsx).toMatch(/className=\{s\.chrome\}\s+data-tauri-drag-region/)
    const theaterChromeRule = css.match(/\.sheet\[data-video-theater\]\s+\.chrome\s*\{[^}]*\}/)?.[0] ?? ''
    expect(theaterChromeRule).not.toMatch(/pointer-events\s*:\s*none/)
  })
})
