import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import tauriBuildRs from '../../src-tauri/build.rs?raw'
import mainCapJson from '../../src-tauri/capabilities/main.json?raw'

const eqPopoverCss = readFileSync(new URL('../components/EqualizerPopover.module.css', import.meta.url), 'utf8')

const mockPlayerState: {
  isPlaying: boolean
  current: {
    service?: 'vk' | 'sc' | 'spotify' | 'youtube'
    key?: string
    localPath?: string
    url?: string
  } | null
} = { isPlaying: false, current: null }
vi.mock('../player/store', () => ({
  usePlayer: Object.assign(
    (selector?: (s: typeof mockPlayerState) => unknown) => (selector ? selector(mockPlayerState) : mockPlayerState),
    { getState: () => mockPlayerState },
  ),
}))

import { EqualizerPopover } from '../components/EqualizerPopover'
import { flushAllPersisted } from '../lib/persist'
import {
  activeSpeedPreset,
  applyEqualizerSpeedToEngine,
  clampPlaybackRate,
  computeAutoGainDb,
  computeYtEqDockLayout,
  EQ_FREQUENCIES,
  EQ_PRESETS,
  isEqualizerActive,
  isYtWebviewEqDocked,
  markEqualizerOutsideDismiss,
  normalizationGain,
  onSpeedChange,
  sampleResponseCurveDb,
  useEqualizer,
  wasEqualizerJustDismissed,
} from './equalizer'

describe('equalizer store, DSP math, and popover SSR', () => {
  test('normalization ignores silence, smooths changes and limits boost and attenuation', () => {
    expect(normalizationGain(0, 0.75)).toBe(0.75)
    expect(normalizationGain(0.126, 1)).toBeCloseTo(1)
    expect(normalizationGain(0.02, 1)).toBeGreaterThan(1)
    expect(normalizationGain(0.5, 1)).toBeLessThan(1)
    expect(normalizationGain(0.02, 2)).toBe(2)
    expect(normalizationGain(0.9, 0.5)).toBe(0.5)
  })

  beforeEach(() => {
    mockPlayerState.isPlaying = false
    mockPlayerState.current = null
    useEqualizer.getState().resetEqualizer()
    useEqualizer.setState({ popoverOpen: false, anchorRect: null, eqMode: 'ready' })
    Object.assign(useEqualizer.getInitialState(), useEqualizer.getState())
  })

  test('applies curated presets, marks custom on manual tweaks, and resets cleanly', () => {
    useEqualizer.getState().applyPreset('bass')
    let st = useEqualizer.getState()
    expect(st.presetId).toBe('bass')
    expect(st.bassBoost).toBe(4.5)
    expect(st.bands[0]).toBe(6)
    expect(isEqualizerActive(st)).toBe(true)

    useEqualizer.getState().setBand(2, 19)
    st = useEqualizer.getState()
    expect(st.presetId).toBe('custom')
    expect(st.bands[2]).toBe(12)

    useEqualizer.getState().setStereoWidth(260)
    expect(useEqualizer.getState().stereoWidth).toBe(200)

    useEqualizer.getState().setReverb(-5)
    expect(useEqualizer.getState().reverb).toBe(0)

    useEqualizer.getState().resetEqualizer()
    st = useEqualizer.getState()
    expect(st.presetId).toBe('flat')
    expect(st.bassBoost).toBe(0)
    expect(st.stereoWidth).toBe(100)
    expect(st.bands).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    expect(isEqualizerActive(st)).toBe(false)
  })

  test('computeAutoGainDb reduces preamp headroom proportionally when autoGain is enabled', () => {
    const compensated = computeAutoGainDb({
      bands: [8, 6, 2, 0, 0, 0, 0, 0, 0, 0],
      bassBoost: 4,
      clarity: 0,
      preampDb: 0,
      autoGain: true,
    })
    expect(compensated).toBeLessThan(-4)
    expect(compensated).toBeGreaterThanOrEqual(-18)

    const uncompensated = computeAutoGainDb({
      bands: [8, 6, 2, 0, 0, 0, 0, 0, 0, 0],
      bassBoost: 4,
      clarity: 0,
      preampDb: 3,
      autoGain: false,
    })
    expect(uncompensated).toBe(3)
  })

  test('sampleResponseCurveDb reflects bass/clarity boosts and zeros out when bypassed', () => {
    const phonk = EQ_PRESETS.find((p) => p.id === 'phonk')!
    const curve = sampleResponseCurveDb(EQ_FREQUENCIES, {
      enabled: true,
      bands: phonk.bands,
      bassBoost: phonk.bassBoost,
      clarity: phonk.clarity,
    })
    expect(curve[0]).toBeGreaterThan(8) // 32 Hz boosted by band + bassBoost
    expect(curve[4]).toBeLessThan(0) // 500 Hz dipped in phonk V-curve
    expect(curve[8]).toBeGreaterThan(5) // 8 kHz clarity boost

    const bypassed = sampleResponseCurveDb(EQ_FREQUENCIES, {
      enabled: false,
      bands: phonk.bands,
      bassBoost: phonk.bassBoost,
      clarity: phonk.clarity,
    })
    expect(Array.from(bypassed)).toEqual(new Array(EQ_FREQUENCIES.length).fill(0))
  })

  test('renders Russian studio EqualizerPopover cleanly with presets, macros, and all 10 frequency bands', () => {
    useEqualizer.setState({ popoverOpen: true })
    Object.assign(useEqualizer.getInitialState(), useEqualizer.getState())
    const html = renderToStaticMarkup(createElement(EqualizerPopover))

    expect(html).toContain('Эквалайзер')
    expect(html).toContain('Мощный бас')
    expect(html).toContain('Фонк')
    expect(html).toContain('Бас')
    expect(html).toContain('Чистота')
    expect(html).toContain('Стереоширина')
    expect(html).toContain('Пространство')
    expect(html).toContain('16К')
    expect(html).toContain('Защита от перегруза')
    expect(html).toContain('Темп и эффекты')
    expect(html).toContain('Slowed + Reverb')
    expect(html).toContain('Nightcore')
    expect(html).toContain('Тон')

    useEqualizer.setState({ eqMode: 'spotify' })
    Object.assign(useEqualizer.getInitialState(), useEqualizer.getState())
    const spotifyHtml = renderToStaticMarkup(createElement(EqualizerPopover))
    expect(spotifyHtml).toContain('Треки Spotify воспроизводятся напрямую')
    expect(spotifyHtml).toContain('Недоступно для Spotify')

    useEqualizer.setState({ eqMode: 'ready' })
    Object.assign(useEqualizer.getInitialState(), useEqualizer.getState())
    mockPlayerState.current = { service: 'youtube', key: 'yt:abc12345678', url: 'http://ytstream.localhost/yt/stream/a' }
    const ytHtml = renderToStaticMarkup(createElement(EqualizerPopover))
    expect(ytHtml).toContain('YouTube')
    expect(ytHtml).toContain('disabled=""')
  })

  test('clampPlaybackRate clamps to 0.5..1.5, rounds to 2 decimals, and falls back to 1', () => {
    expect(clampPlaybackRate(0.2)).toBe(0.5)
    expect(clampPlaybackRate(2.4)).toBe(1.5)
    expect(clampPlaybackRate(0.854)).toBe(0.85)
    expect(clampPlaybackRate(1.256)).toBe(1.26)
    expect(clampPlaybackRate(Number.NaN)).toBe(1)
    expect(clampPlaybackRate(Number.POSITIVE_INFINITY)).toBe(1)
  })

  test('toggleSlowedReverb and toggleNightcore toggle speed, pitch, and companion DSP macros cleanly', () => {
    expect(activeSpeedPreset(useEqualizer.getState())).toBeNull()

    // Toggle Slowed + Reverb on
    useEqualizer.getState().toggleSlowedReverb()
    let st = useEqualizer.getState()
    expect(st.enabled).toBe(true)
    expect(st.playbackRate).toBe(0.85)
    expect(st.preservesPitch).toBe(false)
    expect(st.reverb).toBe(42)
    expect(st.stereoWidth).toBe(118)
    expect(st.presetId).toBe('custom')
    expect(activeSpeedPreset(st)).toBe('slowed')
    expect(isEqualizerActive(st)).toBe(true)

    // Higher reverb/stereoWidth is preserved when re-entering Slowed + Reverb
    useEqualizer.getState().setReverb(65)
    useEqualizer.getState().setStereoWidth(145)
    useEqualizer.getState().setPlaybackRate(1)
    useEqualizer.getState().toggleSlowedReverb()
    st = useEqualizer.getState()
    expect(st.reverb).toBe(65)
    expect(st.stereoWidth).toBe(145)
    expect(activeSpeedPreset(st)).toBe('slowed')

    // Toggle Slowed + Reverb off resets speed, pitch, reverb, and stereoWidth
    useEqualizer.getState().toggleSlowedReverb()
    st = useEqualizer.getState()
    expect(st.playbackRate).toBe(1)
    expect(st.preservesPitch).toBe(true)
    expect(st.reverb).toBe(0)
    expect(st.stereoWidth).toBe(100)
    expect(activeSpeedPreset(st)).toBeNull()
    expect(isEqualizerActive(st)).toBe(false)

    // Toggle Nightcore on
    useEqualizer.getState().setReverb(30)
    useEqualizer.getState().toggleNightcore()
    st = useEqualizer.getState()
    expect(st.enabled).toBe(true)
    expect(st.playbackRate).toBe(1.25)
    expect(st.preservesPitch).toBe(false)
    expect(st.clarity).toBe(2)
    expect(st.reverb).toBe(0)
    expect(st.presetId).toBe('custom')
    expect(activeSpeedPreset(st)).toBe('nightcore')

    // Toggle Nightcore off resets speed, pitch, and clarity
    useEqualizer.getState().toggleNightcore()
    st = useEqualizer.getState()
    expect(st.playbackRate).toBe(1)
    expect(st.preservesPitch).toBe(true)
    expect(st.clarity).toBe(0)
    expect(activeSpeedPreset(st)).toBeNull()
    expect(isEqualizerActive(st)).toBe(false)
  })

  test('resetSpeed only resets speed/pitch while resetEqualizer resets both EQ and speed/pitch', () => {
    useEqualizer.getState().applyPreset('bass')
    useEqualizer.getState().setPlaybackRate(1.2)
    useEqualizer.getState().setPreservesPitch(false)

    useEqualizer.getState().resetSpeed()
    let st = useEqualizer.getState()
    expect(st.playbackRate).toBe(1)
    expect(st.preservesPitch).toBe(true)
    expect(st.bassBoost).toBe(4.5)

    useEqualizer.getState().setPlaybackRate(0.85)
    useEqualizer.getState().setPreservesPitch(false)
    useEqualizer.getState().resetEqualizer()
    st = useEqualizer.getState()
    expect(st.playbackRate).toBe(1)
    expect(st.preservesPitch).toBe(true)
    expect(st.bassBoost).toBe(0)
    expect(st.presetId).toBe('flat')
  })

  test('isEqualizerActive reports active for modified speed or pitch even with flat EQ or enabled=false', () => {
    const flatBase = {
      enabled: false,
      presetId: 'flat' as const,
      preampDb: 0,
      bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      bassBoost: 0,
      clarity: 0,
      stereoWidth: 100,
      reverb: 0,
    }
    expect(isEqualizerActive(flatBase)).toBe(false)
    expect(isEqualizerActive({ ...flatBase, playbackRate: 1, preservesPitch: true })).toBe(false)
    expect(isEqualizerActive({ ...flatBase, playbackRate: 0.85, preservesPitch: true })).toBe(true)
    expect(isEqualizerActive({ ...flatBase, playbackRate: 1, preservesPitch: false })).toBe(true)
    expect(isEqualizerActive({ ...flatBase, enabled: true, playbackRate: 1.25, preservesPitch: false })).toBe(true)
  })

  test('onSpeedChange and applyEqualizerSpeedToEngine fire on speed/pitch updates only', () => {
    const events: Array<[number, boolean]> = []
    const offSub = onSpeedChange((rate, preserve) => events.push([rate, preserve]))
    const applied: Array<[number, boolean]> = []
    const offApply = applyEqualizerSpeedToEngine((rate, preserve) => applied.push([rate, preserve]))
    try {
      expect(events).toEqual([])
      expect(applied).toEqual([[1, true]])

      // Unrelated EQ tweak must not fire speed listeners
      useEqualizer.getState().setBand(0, 4)
      expect(events).toEqual([])
      expect(applied).toEqual([[1, true]])

      useEqualizer.getState().setPlaybackRate(0.85)
      useEqualizer.getState().setPreservesPitch(false)
      expect(events).toEqual([
        [0.85, true],
        [0.85, false],
      ])
      expect(applied).toEqual([
        [1, true],
        [0.85, true],
        [0.85, false],
      ])
    } finally {
      offSub()
      offApply()
    }
  })

  test('persists playbackRate and preservesPitch and hydrates both legacy and new eq-settings-v1 payloads', async () => {
    const storage = new Map<string, string>()
    const prevStorage = globalThis.localStorage
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, v) },
        removeItem: (k: string) => { storage.delete(k) },
      },
    })
    try {
      useEqualizer.getState().setPlaybackRate(0.85)
      useEqualizer.getState().setPreservesPitch(false)
      await flushAllPersisted()
      const savedRaw = storage.get('nocturne:eq-settings-v1')
      expect(savedRaw).toBeTruthy()
      const saved = JSON.parse(savedRaw!) as { playbackRate?: number; preservesPitch?: boolean }
      expect(saved.playbackRate).toBe(0.85)
      expect(saved.preservesPitch).toBe(false)

      // Fresh module hydration: legacy payload without playbackRate / preservesPitch
      vi.resetModules()
      storage.set(
        'nocturne:eq-settings-v1',
        JSON.stringify({
          enabled: true,
          presetId: 'bass',
          preampDb: 0,
          autoGain: true,
          bands: [6, 5.5, 4, 1.5, -0.5, 0, 1, 2, 2.5, 2],
          bassBoost: 4.5,
          clarity: 1.5,
          stereoWidth: 108,
          reverb: 0,
        }),
      )
      const legacyMod = await import('./equalizer')
      await legacyMod.initEqualizer()
      expect(legacyMod.useEqualizer.getState().playbackRate).toBe(1)
      expect(legacyMod.useEqualizer.getState().preservesPitch).toBe(true)

      // Fresh module hydration: saved speed/pitch clamps out-of-range rate and notifies listeners
      vi.resetModules()
      storage.set(
        'nocturne:eq-settings-v1',
        JSON.stringify({
          enabled: true,
          presetId: 'custom',
          playbackRate: 2.2,
          preservesPitch: false,
          reverb: 42,
        }),
      )
      const hydratedMod = await import('./equalizer')
      const notified: Array<[number, boolean]> = []
      const off = hydratedMod.onSpeedChange((r, p) => notified.push([r, p]))
      await hydratedMod.initEqualizer()
      off()
      expect(hydratedMod.useEqualizer.getState().playbackRate).toBe(1.5)
      expect(hydratedMod.useEqualizer.getState().preservesPitch).toBe(false)
      expect(notified).toEqual([[1.5, false]])
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: prevStorage,
      })
    }
  })

  test('permits audio_stream_register in Tauri ACL and wraps preset pills without horizontal clipping', () => {
    const cap = JSON.parse(mainCapJson) as { permissions: unknown[] }
    expect(tauriBuildRs).toContain('"audio_stream_register"')
    expect(tauriBuildRs).toContain('"yt_subscribe"')
    expect(tauriBuildRs).toContain('"window_is_fullscreen"')
    expect(tauriBuildRs).toContain('"app_quit_ready"')
    expect(tauriBuildRs).toContain('"secret_store_get"')
    expect(tauriBuildRs).toContain('"secret_store_set"')
    expect(tauriBuildRs).toContain('"deep_link_take_app_link"')
    expect(cap.permissions).toContain('allow-audio-stream-register')
    expect(cap.permissions).toContain('allow-yt-subscribe')
    expect(cap.permissions).toContain('allow-window-is-fullscreen')
    expect(cap.permissions).toContain('allow-app-quit-ready')
    expect(cap.permissions).toContain('allow-secret-store-get')
    expect(cap.permissions).toContain('allow-secret-store-set')
    expect(cap.permissions).toContain('allow-deep-link-take-app-link')

    expect(eqPopoverCss).toMatch(/\.presetsRow\s*\{[^}]*flex-wrap:\s*wrap/s)
  })

  test('YouTube WebView2 equalizer docking reserves strict non-overlapping space across desktop widths', () => {
    for (const vw of [760, 960, 1080, 1240, 1440, 1920, 2560]) {
      const dock = computeYtEqDockLayout(vw)
      const videoRightBound = vw - dock.reserveRight
      expect(dock.panelWidth).toBeGreaterThanOrEqual(300)
      expect(dock.panelWidth).toBeLessThanOrEqual(620)
      expect(dock.panelLeft + dock.panelWidth + dock.rightMargin).toBe(vw)
      expect(videoRightBound).toBeLessThanOrEqual(dock.panelLeft - dock.gap)
      expect(dock.compact).toBe(dock.panelWidth < 530)
    }

    expect(
      isYtWebviewEqDocked({
        eqOpen: true,
        nowPlaying: true,
        audioOnly: false,
        currentService: 'youtube',
        currentUrl: 'yt-webview:45Z8enCX3yM',
      }),
    ).toBe(true)
    expect(
      isYtWebviewEqDocked({
        eqOpen: true,
        nowPlaying: true,
        audioOnly: true,
        currentService: 'youtube',
        currentUrl: 'yt-webview:45Z8enCX3yM',
      }),
    ).toBe(false)
    expect(
      isYtWebviewEqDocked({
        eqOpen: true,
        nowPlaying: true,
        audioOnly: false,
        currentService: 'youtube',
        currentUrl: 'http://ytstream.localhost/yt/stream/abc',
      }),
    ).toBe(false)
    expect(
      isYtWebviewEqDocked({
        eqOpen: false,
        nowPlaying: true,
        audioOnly: false,
        currentService: 'youtube',
        currentUrl: 'yt-webview:45Z8enCX3yM',
      }),
    ).toBe(false)
    // Stays docked when track.url is transiently absent during switch or resolved via streamCache meta
    expect(
      isYtWebviewEqDocked({
        eqOpen: true,
        nowPlaying: true,
        audioOnly: false,
        currentService: 'youtube',
        currentUrl: undefined,
        metaAudioUrl: 'yt-webview:45Z8enCX3yM',
      }),
    ).toBe(true)
    expect(
      isYtWebviewEqDocked({
        eqOpen: true,
        nowPlaying: true,
        audioOnly: false,
        currentService: 'youtube',
        currentUrl: undefined,
        wasWebviewFallback: true,
        isLoading: true,
      }),
    ).toBe(true)
    expect(
      isYtWebviewEqDocked({
        eqOpen: true,
        nowPlaying: true,
        audioOnly: false,
        currentService: 'youtube',
        currentUrl: undefined,
        wasWebviewFallback: true,
        isLoading: false,
      }),
    ).toBe(false)
  })

  test('closing EqualizerPopover never triggers YouTube WebView2 overlay blocking', () => {
    const ytStageSrc = readFileSync(new URL('../youtube/YouTubeVideoStage.tsx', import.meta.url), 'utf8')
    const eqPopSrc = readFileSync(new URL('../components/EqualizerPopover.tsx', import.meta.url), 'utf8')
    expect(eqPopSrc).toContain('data-eq-popover="true"')
    expect(ytStageSrc).toContain("!eqOpenNow && node.closest('[data-eq-popover=\"true\"]')")
    expect(ytStageSrc).toContain('data-yt-native-viewport=')
  })

  test('outside equalizer dismiss suppresses immediate click-through video toggle and expires cleanly', () => {
    markEqualizerOutsideDismiss(1000)
    expect(wasEqualizerJustDismissed(1050)).toBe(true)
    expect(wasEqualizerJustDismissed(1350)).toBe(true)
    expect(wasEqualizerJustDismissed(1400)).toBe(false)
  })
})
