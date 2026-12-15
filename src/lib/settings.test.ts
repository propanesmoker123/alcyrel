import { describe, expect, test } from 'vitest'
import { DEFAULT_HOTKEYS } from './hotkeys'
import { DEFAULT_SETTINGS, KARAOKE_STYLES, PARTICLE_STYLES, mergeSettings } from './settings'

describe('mergeSettings', () => {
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
    const s = mergeSettings({ wallpaperDim: 0.3, closeToTray: false, accent: '#30d158' })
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
      karaokeStyle: 'silk',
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
      particleStyle: 'auto',
    })
  })

  test('offers exactly nine styles and upgrades old choices without turning effects back on', () => {
    expect(KARAOKE_STYLES).toEqual(['prism', 'bounce', 'orbit', 'spectrum', 'silk', 'neon', 'comet', 'liquid', 'bloom'])
    for (const [old, next] of Object.entries({ auto: 'silk', wave: 'bounce', swing: 'bounce', echo: 'neon', marker: 'liquid' })) {
      const settings = mergeSettings({ lyrics: { karaokeStyle: old, effects: false, wordSync: false, particles: false } })
      expect(settings.lyrics).toMatchObject({ karaokeStyle: next, semantic: true, effects: false, wordSync: false, particles: false })
      expect(mergeSettings(settings)).toEqual(settings)
    }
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
})
