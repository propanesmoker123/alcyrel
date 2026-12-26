import { afterEach, describe, expect, test, vi } from 'vitest'
import { DEFAULT_HOTKEYS } from './hotkeys'
import {
  DEFAULT_SETTINGS, KARAOKE_STYLES, PARTICLE_SCENES, PARTICLE_STYLES,
  initSettings, mergeSettings, selectedParticleStyle, useSettings,
} from './settings'

describe('remembering karaoke and background choices', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    useSettings.setState(useSettings.getInitialState(), true)
  })

  test('only manual overrides survive unrelated edits, and Auto clears each one independently', async () => {
    vi.useFakeTimers()
    let json: string | null = null
    vi.stubGlobal('localStorage', {
      getItem: () => json,
      setItem: (_key: string, value: string) => { json = value },
    })
    const reload = async () => {
      await vi.runAllTimersAsync()
      useSettings.setState(useSettings.getInitialState(), true)
      await initSettings()
      return useSettings.getState().lyrics
    }
    const savedLyrics = () => JSON.parse(json!).lyrics
    const { update, updateIsland, updateLyrics, setParticleStyle } = useSettings.getState()
    const automatic = { karaokeStyle: 'auto', particleStyle: 'auto' }
    expect(await reload()).toMatchObject(automatic)
    expect(json).toBeNull()
    update({ crossfade: 5, coverEffect: 'halo' })
    expect(await reload()).toMatchObject(automatic)
    expect(useSettings.getState().coverEffect).toBe('halo')
    expect(savedLyrics()).not.toHaveProperty('karaokeStyle')
    expect(savedLyrics()).not.toHaveProperty('particleStyle')

    updateLyrics({ karaokeStyle: 'silk' })
    updateLyrics({ karaokeStyle: 'bloom' })
    expect(await reload()).toMatchObject({ karaokeStyle: 'bloom', particleStyle: 'auto' })
    expect(savedLyrics()).not.toHaveProperty('particleStyle')
    setParticleStyle('rain')
    setParticleStyle('stars')
    updateIsland({ enabled: false })
    expect(await reload()).toMatchObject({ karaokeStyle: 'bloom', particleStyle: 'stars' })

    updateLyrics({ karaokeStyle: 'auto' })
    updateLyrics({ textSize: 'large' })
    expect(await reload()).toMatchObject({ karaokeStyle: 'auto', particleStyle: 'stars' })
    expect(savedLyrics()).not.toHaveProperty('karaokeStyle')
    setParticleStyle('off')
    expect(selectedParticleStyle(await reload())).toBe('off')
    setParticleStyle('auto')
    expect(await reload()).toMatchObject({ ...automatic, textSize: 'large' })
    expect(savedLyrics()).not.toHaveProperty('particleStyle')
  })
})

describe('mergeSettings', () => {
  test('defaults cover effect to wave, migrates removed spectrum to wave, and stays separate from queue effects', () => {
    expect(mergeSettings({}).coverEffect).toBe('wave')
    expect(mergeSettings({ coverEffect: 'spectrum' }).coverEffect).toBe('wave')
    expect(mergeSettings({ coverEffect: 'invalid' }).coverEffect).toBe('wave')
    for (const coverEffect of ['wave', 'halo', 'off']) {
      expect(mergeSettings({ coverEffect, queueEffect: 'stars', lowPower: true }))
        .toMatchObject({ coverEffect, queueEffect: 'stars', lowPower: true })
    }
  })

  test('keeps queue effects independent from lyrics, with a default for older settings', () => {
    expect(mergeSettings({}).queueEffect).toBe('auto')
    expect(mergeSettings({ queueEffect: 'old-preset' }).queueEffect).toBe('auto')
    for (const queueEffect of ['auto', 'wave', 'vinyl', 'aurora', 'stars', 'off']) {
      const loaded = mergeSettings({ queueEffect, lowPower: true })
      expect(loaded.queueEffect).toBe(queueEffect)
      expect(loaded.lyrics).toEqual(DEFAULT_SETTINGS.lyrics)
    }
  })

  test('audio and performance options are opt-in and service corrections can only attenuate', () => {
    expect(mergeSettings({})).toMatchObject({ lowPower: false, normalizeVolume: false })
    expect(mergeSettings({ lowPower: true, normalizeVolume: true, serviceTrim: { vk: 7, sc: -20, spotify: -3 } }))
      .toMatchObject({ lowPower: true, normalizeVolume: true, serviceTrim: { vk: 0, sc: -12, spotify: -3, youtube: 0 } })
  })

  test('wave comments are on unless turned off', () => {
    expect(mergeSettings(null).waveComments).toBe(true)
    expect(mergeSettings({ waveComments: false }).waveComments).toBe(false)
    expect(mergeSettings({ waveComments: 'no' }).waveComments).toBe(true)
  })

  test('returns defaults for missing or broken input', () => {
    expect(mergeSettings(null)).toEqual(DEFAULT_SETTINGS)
    expect(mergeSettings('garbage')).toEqual(DEFAULT_SETTINGS)
    expect(mergeSettings([1, 2])).toEqual(DEFAULT_SETTINGS)
  })

  test('keeps valid saved values', () => {
    const s = mergeSettings({ wallpaperDim: 0.3, closeToTray: false, friendInvitations: false, accent: '#30d158' })
    expect(s.friendInvitations).toBe(false)
    expect(mergeSettings({}).friendInvitations).toBe(true)
    expect(s.wallpaperDim).toBe(0.3)
    expect(s.closeToTray).toBe(false)
    expect(s.accent).toBe('#30d158')
  })

  test('clamps out-of-range numbers and rejects wrong types', () => {
    const s = mergeSettings({ wallpaperDim: 5, wallpaperBlur: -3, closeToTray: 'yes', accent: 'url(evil)' })
    expect(s.wallpaperDim).toBe(0.9)
    expect(s.wallpaperBlur).toBe(0)
    expect(s.closeToTray).toBe(DEFAULT_SETTINGS.closeToTray)
    expect(s.accent).toBe('auto')
  })

  test('merges hotkeys action by action and ignores unknown actions', () => {
    const s = mergeSettings({ hotkeys: { next: 'Ctrl+Shift+N', bogus: 'Ctrl+B', prev: 42 } })
    expect(s.hotkeys.next).toBe('Ctrl+Shift+N')
    expect(s.hotkeys.prev).toBe(DEFAULT_HOTKEYS.prev)
    expect('bogus' in s.hotkeys).toBe(false)
  })

  test('a newly added hotkey never takes a combination the user already gave to another action', () => {
    const s = mergeSettings({ hotkeys: { toggleLike: 'ctrl+alt+f' } })
    expect(s.hotkeys.toggleLike).toBe('ctrl+alt+f')
    expect(s.hotkeys.quickSearch).toBe('')
    expect(mergeSettings({ hotkeys: {} }).hotkeys.quickSearch).toBe('Ctrl+Alt+F')
    expect(mergeSettings({ hotkeys: { quickSearch: 'Ctrl+Alt+K' } }).hotkeys.quickSearch).toBe('Ctrl+Alt+K')
  })

  test('validates the wallpaper config', () => {
    expect(mergeSettings({ wallpaper: { kind: 'preset', preset: 'ocean' } }).wallpaper).toEqual({ kind: 'preset', preset: 'ocean' })
    expect(mergeSettings({ wallpaper: { kind: 'preset', preset: 'nope' } }).wallpaper).toEqual(DEFAULT_SETTINGS.wallpaper)
    expect(mergeSettings({ wallpaper: { kind: 'video', src: 'C:/x.mp4' } }).wallpaper).toEqual({ kind: 'video', src: 'C:/x.mp4' })
    expect(mergeSettings({ wallpaper: { kind: 'video' } }).wallpaper).toEqual(DEFAULT_SETTINGS.wallpaper)
  })

  test('keeps a saved island position and lock, rejects junk', () => {
    const s = mergeSettings({ island: { position: { x: -1500, y: 40 }, locked: true } })
    expect(s.island.position).toEqual({ x: -1500, y: 40 })
    expect(s.island.locked).toBe(true)
    expect(mergeSettings({ island: { position: { x: 'a', y: 2 } } }).island.position).toBeNull()
    expect(mergeSettings({ island: { position: 7 } }).island.position).toBeNull()
    expect(mergeSettings({}).island.locked).toBe(false)
  })

  test('accepts any hex accent and waveform colour, falls back on junk', () => {
    expect(mergeSettings({ accent: '#12ab9f', waveColor: '#FFAA00' })).toMatchObject({ accent: '#12ab9f', waveColor: '#FFAA00' })
    expect(mergeSettings({ accent: 'red', waveColor: 'url(x)' })).toMatchObject({ accent: 'auto', waveColor: 'accent' })
  })

  test('track progress on the compact island: a ring around the cover by default, any known style or off', () => {
    expect(mergeSettings({}).island.progress).toBe('ring')
    for (const style of ['off', 'ring', 'outline', 'fill', 'bar'] as const) expect(mergeSettings({ island: { progress: style } }).island.progress).toBe(style)
    expect(mergeSettings({ island: { progress: 'rainbow' } }).island.progress).toBe('ring')
  })

  test('keeps island transparency within the readable range', () => {
    expect(mergeSettings({}).island.transparency).toBe(0)
    expect(mergeSettings({ island: { transparency: 0.4 } }).island.transparency).toBe(0.4)
    expect(mergeSettings({ island: { transparency: 3 } }).island.transparency).toBe(0.7)
    expect(mergeSettings({ island: { transparency: 'x' } }).island.transparency).toBe(0)
  })

  test('merges island options', () => {
    const s = mergeSettings({ island: { expandOn: 'click', monitor: 'DISPLAY2', enabled: 'no' } })
    expect(s.island.expandOn).toBe('click')
    expect(s.island.monitor).toBe('DISPLAY2')
    expect(s.island.enabled).toBe(DEFAULT_SETTINGS.island.enabled)
  })

  test('validates lyrics ambientBg, wordSync, effects, notifications, particles, and particleStyle settings', () => {
    expect(DEFAULT_SETTINGS.lyrics).toEqual({
      ambientBg: true,
      wordSync: true,
      effects: true,
      notifications: false,
      particles: true,
      particleStyle: 'auto',
      particleLevel: 'normal',
      karaokeStyle: 'auto',
      semantic: true,
      textSize: 'normal',
      centered: false,
    })
    const s = mergeSettings({
      lyrics: {
        ambientBg: false,
        wordSync: false,
        effects: false,
        notifications: 'bad',
        particles: false,
        particleStyle: 'rain',
      },
    })
    expect(s.lyrics).toEqual({
      ...DEFAULT_SETTINGS.lyrics,
      ambientBg: false,
      wordSync: false,
      effects: false,
      notifications: false,
      particles: false,
      particleStyle: 'rain',
    })
    expect(mergeSettings({ lyrics: { particleStyle: 'confetti' } }).lyrics).toMatchObject({
      particleStyle: 'off',
    })
  })

  test('restores automatic karaoke alongside all nine manual styles without turning effects back on', () => {
    expect(KARAOKE_STYLES).toEqual(['auto', 'prism', 'bounce', 'orbit', 'spectrum', 'silk', 'neon', 'comet', 'liquid', 'bloom'])
    for (const [old, next] of Object.entries({ auto: 'auto', silk: 'silk', wave: 'bounce', swing: 'bounce', echo: 'neon', marker: 'liquid' })) {
      const settings = mergeSettings({ lyrics: { karaokeStyle: old, effects: false, wordSync: false, particles: false } })
      expect(settings.lyrics).toMatchObject({ karaokeStyle: next, semantic: true, effects: false, wordSync: false, particles: false })
      expect(mergeSettings(settings)).toEqual(settings)
    }
    expect(mergeSettings({ lyrics: { particleStyle: 'petals' } }).lyrics.karaokeStyle).toBe('auto')
    expect(mergeSettings({ lyrics: { semantic: false, karaokeStyle: 'orbit' } }).lyrics).toMatchObject({ semantic: false, karaokeStyle: 'orbit' })
  })

  test('retains every lyrics preset and reading choice, including in low power mode', () => {
    for (const karaokeStyle of KARAOKE_STYLES) {
      const lyrics = { karaokeStyle, textSize: 'large', centered: true, effects: false }
      expect(mergeSettings({ lowPower: true, lyrics }).lyrics).toMatchObject(lyrics)
    }
    for (const particleStyle of PARTICLE_STYLES) {
      const lyrics = { particleStyle, particleLevel: 'soft', particles: false }
      expect(mergeSettings({ lyrics }).lyrics).toMatchObject(lyrics)
    }
  })

  test('defaults both styles to Auto in new profiles and older settings without choices', () => {
    for (const saved of [null, {}, { lyrics: { notifications: true } }]) {
      const loaded = mergeSettings(saved)
      expect(loaded.lyrics).toMatchObject({ karaokeStyle: 'auto', particleStyle: 'auto', particles: true })
      expect(selectedParticleStyle(loaded.lyrics)).toBe('auto')
    }
  })

  test('keeps all thirteen backgrounds plus Auto and Off selectable and maps invalid values to Off', () => {
    expect(PARTICLE_SCENES).toHaveLength(13)
    expect(PARTICLE_STYLES).toEqual(['auto', ...PARTICLE_SCENES, 'off'])
    const lyrics = {
      ambientBg: false, particles: true, particleLevel: 'bright',
      wordSync: false, semantic: true, karaokeStyle: 'neon', textSize: 'large', centered: true,
    }
    const retired = ['unknown', '', null]
    for (const particleStyle of retired) {
      const migrated = mergeSettings({
        lyrics: { ...lyrics, particleStyle }, queueEffect: 'vinyl', wallpaperBlur: 12, lowPower: true,
      })
      expect(migrated.lyrics).toMatchObject({ ...lyrics, particleStyle: 'off' })
      expect(selectedParticleStyle(migrated.lyrics)).toBe('off')
      expect(migrated).toMatchObject({ queueEffect: 'vinyl', wallpaperBlur: 12, lowPower: true })
      expect(mergeSettings(migrated)).toEqual(migrated)
    }
  })

  test('preserves permitted choices and respects the old explicit particles-off switch', () => {
    for (const particleStyle of ['auto', ...PARTICLE_SCENES]) {
      const on = mergeSettings({ lyrics: { particleStyle, particles: true } }).lyrics
      expect(selectedParticleStyle(on)).toBe(particleStyle)
      const off = mergeSettings({ lyrics: { particleStyle, particles: false } }).lyrics
      expect(off).toMatchObject({ particleStyle, particles: false })
      expect(selectedParticleStyle(off)).toBe('off')
    }
    for (const particles of [false, true]) {
      const savedOff = mergeSettings({ lyrics: { particleStyle: 'off', particles } }).lyrics
      expect(savedOff).toMatchObject({ particleStyle: 'off', particles })
      expect(selectedParticleStyle(savedOff)).toBe('off')
    }
    const legacyOff = mergeSettings({ lyrics: { particles: false } }).lyrics
    expect(legacyOff).toMatchObject({ particleStyle: 'auto', particles: false })
    expect(selectedParticleStyle(legacyOff)).toBe('off')
  })

  test('does not enable effects on migration or retain unknown display options', () => {
    const lyrics = { karaokeStyle: 'old', particleLevel: 99, centered: 'true', textSize: 'tiny', effects: false, particles: false }
    expect(mergeSettings({ lyrics }).lyrics).toEqual({ ...DEFAULT_SETTINGS.lyrics, effects: false, particles: false })
  })

  test('validates crossfade duration between 0 and 12 seconds', () => {
    expect(DEFAULT_SETTINGS.crossfade).toBe(3)
    expect(mergeSettings({}).crossfade).toBe(3)
    expect(mergeSettings({ crossfade: 0 }).crossfade).toBe(0)
    expect(mergeSettings({ crossfade: 7.4 }).crossfade).toBe(7)
    expect(mergeSettings({ crossfade: 30 }).crossfade).toBe(12)
    expect(mergeSettings({ crossfade: -2 }).crossfade).toBe(0)
    expect(mergeSettings({ crossfade: 'yes' }).crossfade).toBe(3)
  })

  test('validates downloadDir as a trimmed string defaulting to empty', () => {
    expect(DEFAULT_SETTINGS.downloadDir).toBe('')
    expect(mergeSettings({}).downloadDir).toBe('')
    expect(mergeSettings({ downloadDir: '  D:\\Music\\Alcyrel  ' }).downloadDir).toBe('D:\\Music\\Alcyrel')
    expect(mergeSettings({ downloadDir: 123 }).downloadDir).toBe('')
  })

  test('validates discordRpc defaulting to true', () => {
    expect(DEFAULT_SETTINGS.discordRpc).toBe(true)
    expect(mergeSettings({}).discordRpc).toBe(true)
    expect(mergeSettings({ discordRpc: false }).discordRpc).toBe(false)
    expect(mergeSettings({ discordRpc: 'no' }).discordRpc).toBe(true)
  })

  test('validates obsOverlay settings defaulting to disabled on port 47312', () => {
    expect(DEFAULT_SETTINGS.obsOverlay).toEqual({
      enabled: false,
      port: 47312,
      style: 'island',
      displayMode: 'always',
      hideOnPauseSec: 0,
      showPlatform: true,
      showBrand: true,
    })
    expect(mergeSettings({}).obsOverlay).toEqual(DEFAULT_SETTINGS.obsOverlay)
    expect(
      mergeSettings({
        obsOverlay: {
          enabled: true,
          port: 48000,
          style: 'card',
          displayMode: 'onChange',
          hideOnPauseSec: 0,
          showPlatform: false,
          showBrand: false,
        },
      }).obsOverlay,
    ).toEqual({
      enabled: true,
      port: 48000,
      style: 'card',
      displayMode: 'onChange',
      hideOnPauseSec: 0,
      showPlatform: false,
      showBrand: false,
    })
    expect(mergeSettings({ obsOverlay: { port: 80, style: 'bogus', hideOnPauseSec: 999 } }).obsOverlay).toMatchObject({
      port: 1024,
      style: 'island',
      hideOnPauseSec: 300,
    })
    expect(mergeSettings({ obsOverlay: { port: 0 } }).obsOverlay.port).toBe(47312)
  })
})
