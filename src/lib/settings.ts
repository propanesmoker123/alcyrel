import { create } from 'zustand'
import { DEFAULT_HOTKEYS, type HotkeyAction, type HotkeyMap } from './hotkeys'
import { debouncedSaver, loadJSON } from './persist'
import type { ServiceId } from '../vk/models'

export const WALLPAPER_PRESETS = ['aurora', 'dusk', 'ocean', 'ember'] as const
export type WallpaperPreset = (typeof WALLPAPER_PRESETS)[number]

export type WallpaperConfig =
  | { kind: 'dynamic' }
  | { kind: 'preset'; preset: WallpaperPreset }
  | { kind: 'image' | 'video'; src: string }
  | { kind: 'none' }

/** Track position on the compact island: off, a ring round the cover, the island's outline, a soft fill, a bar in the middle. */
export const ISLAND_PROGRESS_STYLES = ['off', 'ring', 'outline', 'fill', 'bar'] as const
export type IslandProgress = (typeof ISLAND_PROGRESS_STYLES)[number]

export interface IslandSettings {
  enabled: boolean
  expandOn: 'hover' | 'click'
  /** 'always': whenever something is loaded; 'background': only while the main window is hidden or unfocused */
  visibility: 'always' | 'background'
  showOnTrackChange: boolean
  hideInFullscreen: boolean
  /** Monitor name, or null for the primary monitor. */
  monitor: string | null
  /** Window top-left in physical screen px when the user dragged it; null = top centre. */
  position: { x: number; y: number } | null
  /** Pinned in place: dragging is disabled. */
  locked: boolean
  /** 0 = solid black, up to ISLAND_MAX_TRANSPARENCY = mostly see-through. */
  transparency: number
  /** How the compact island shows the track position. */
  progress: IslandProgress
}

export const ISLAND_MAX_TRANSPARENCY = 0.7

export const PARTICLE_SCENES = [
  'rain', 'stars', 'aurora', 'orbits', 'snow', 'constellations', 'bokeh',
  'embers', 'mist', 'petals', 'fireflies', 'tide', 'meteors',
] as const
export const PARTICLE_STYLES = ['auto', ...PARTICLE_SCENES] as const
export type ParticleStyle = (typeof PARTICLE_STYLES)[number]

export const KARAOKE_STYLES = [
  'prism', 'bounce', 'orbit', 'spectrum', 'silk', 'neon', 'comet', 'liquid', 'bloom',
] as const
export type KaraokeStyle = (typeof KARAOKE_STYLES)[number]
export const KARAOKE_META: Record<KaraokeStyle, { label: string; desc: string }> = {
  silk: { label: 'Шёлк', desc: 'Мягкий свет скользит по буквам без движения строки' },
  neon: { label: 'Неон', desc: 'Мягкий ореол вокруг звучащего слова' },
  prism: { label: 'Призма', desc: 'Цветной спектр раскладывается вдоль строки' },
  comet: { label: 'Комета', desc: 'Светящийся след бежит под буквами' },
  bounce: { label: 'Пружина', desc: 'Мягкий отскок на каждом новом слове' },
  liquid: { label: 'Прилив', desc: 'Бирюзовый цвет заполняет буквы снизу вверх' },
  orbit: { label: 'Орбита', desc: 'Светлая точка описывает дугу над словом' },
  bloom: { label: 'Расцвет', desc: 'Свет раскрывается из центра к краям' },
  spectrum: { label: 'Пульс', desc: 'Мини-эквалайзер подпевает голосу' },
}

export const LYRIC_SIZES = ['small', 'normal', 'large'] as const
export const PARTICLE_LEVELS = ['soft', 'normal', 'bright'] as const
export type ParticleLevel = (typeof PARTICLE_LEVELS)[number]

export const QUEUE_EFFECTS = ['auto', 'wave', 'vinyl', 'aurora', 'stars', 'off'] as const
export type QueueEffect = (typeof QUEUE_EFFECTS)[number]

export const PARTICLE_STYLE_META: Record<ParticleStyle, { label: string; short: string; desc: string }> = {
  auto: {
    label: 'Авто под трек',
    short: 'Авто',
    desc: 'Выбор по настроению композиции',
  },
  bokeh: {
    label: 'Оптика (Боке)',
    short: 'Боке',
    desc: 'Мягкие расфокусированные световые блики студийного объектива',
  },
  rain: {
    label: 'Ночной дождь',
    short: 'Дождь',
    desc: 'Дождь за стеклом, дорожки капель и отражения на воде',
  },
  embers: {
    label: 'Пепел и искры',
    short: 'Искры',
    desc: 'Тлеющие угольки со шлейфом и завихрением на ударах баса',
  },
  stars: {
    label: 'Звёздная пыль',
    short: 'Звёзды',
    desc: 'Четырёхлучевые микрозвёзды в три слоя глубокой невесомости',
  },
  mist: {
    label: 'Шёлковый туман',
    short: 'Туман',
    desc: 'Лёгкая дымка клубится над слоями лилового тумана',
  },
  aurora: { label: 'Полярное сияние', short: 'Сияние', desc: 'Северные огни текут над горизонтом' },
  petals: { label: 'Лепестки сакуры', short: 'Сакура', desc: 'Шёлковые лепестки и редкие цветы на тёплом ветру' },
  orbits: { label: 'Кольца Сатурна', short: 'Кольца', desc: 'Световые бусины на наклонных орбитах' },
  fireflies: { label: 'Светлячки', short: 'Светлячки', desc: 'Медленные огоньки с золотистыми шлейфами' },
  snow: { label: 'Первый снег', short: 'Снег', desc: 'Снежинки разной глубины в лёгкой метели' },
  tide: { label: 'Звуковой прилив', short: 'Прилив', desc: 'Световые волны на нижнем краю плеера' },
  constellations: { label: 'Созвездия', short: 'Созвездия', desc: 'Плавающие созвездия соединены тонкими нитями' },
  meteors: { label: 'Метеорный поток', short: 'Метеоры', desc: 'Длинные угасающие хвосты на ночном небе' },
}

export interface LyricsSettings {
  ambientBg: boolean
  wordSync: boolean
  effects: boolean
  semantic: boolean
  notifications: boolean
  particles: boolean
  particleStyle: ParticleStyle
  particleLevel: ParticleLevel
  karaokeStyle: KaraokeStyle
  textSize: (typeof LYRIC_SIZES)[number]
  centered: boolean
}

export interface Settings {
  wallpaper: WallpaperConfig
  wallpaperBlur: number
  wallpaperDim: number
  /** 'auto' (from artwork) or a hex color */
  accent: string
  /** Played part of the waveform: 'accent' or a hex color */
  waveColor: string
  island: IslandSettings
  lyrics: LyricsSettings
  hotkeys: HotkeyMap
  hotkeysEnabled: boolean
  closeToTray: boolean
  broadcastStatus: boolean
  /** SoundCloud comments as avatars over the waveform */
  waveComments: boolean
  /** Crossfade duration in seconds between tracks (0 = off, 1..12 = smooth overlap) */
  crossfade: number
  lowPower: boolean
  queueEffect: QueueEffect
  normalizeVolume: boolean
  serviceTrim: Record<ServiceId, number>
}

export const DEFAULT_SETTINGS: Settings = {
  wallpaper: { kind: 'dynamic' },
  wallpaperBlur: 0,
  wallpaperDim: 0.55,
  accent: 'auto',
  waveColor: 'accent',
  island: { enabled: true, expandOn: 'hover', visibility: 'always', showOnTrackChange: true, hideInFullscreen: true, monitor: null, position: null, locked: false, transparency: 0, progress: 'ring' },
  lyrics: {
    ambientBg: true,
    wordSync: true,
    effects: true,
    semantic: true,
    notifications: false,
    particles: true,
    particleStyle: 'auto',
    particleLevel: 'normal',
    karaokeStyle: 'silk',
    textSize: 'normal',
    centered: false,
  },
  hotkeys: DEFAULT_HOTKEYS,
  hotkeysEnabled: true,
  closeToTray: true,
  broadcastStatus: false,
  waveComments: true,
  crossfade: 3,
  lowPower: false,
  queueEffect: 'auto',
  normalizeVolume: false,
  serviceTrim: { vk: 0, sc: 0, youtube: 0, spotify: 0 },
}

const HEX = /^#[0-9a-f]{6}$/i
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d)
const num = (v: unknown, d: number, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d)
const oneOf = <T extends string>(v: unknown, options: readonly T[], d: T): T => (options.includes(v as T) ? (v as T) : d)

function wallpaper(v: unknown): WallpaperConfig {
  if (!isObj(v)) return DEFAULT_SETTINGS.wallpaper
  switch (v.kind) {
    case 'dynamic':
    case 'none':
      return { kind: v.kind }
    case 'preset':
      return WALLPAPER_PRESETS.includes(v.preset as WallpaperPreset) ? { kind: 'preset', preset: v.preset as WallpaperPreset } : DEFAULT_SETTINGS.wallpaper
    case 'image':
    case 'video':
      return typeof v.src === 'string' && v.src ? { kind: v.kind, src: v.src } : DEFAULT_SETTINGS.wallpaper
    default:
      return DEFAULT_SETTINGS.wallpaper
  }
}

// Old Auto is now the neutral wipe plus an independent word-meaning layer.
function readKaraokeStyle(value: unknown): KaraokeStyle {
  switch (value) {
    case 'wave': case 'swing': return 'bounce'
    case 'echo': return 'neon'
    case 'marker': return 'liquid'
    default: return oneOf(value, KARAOKE_STYLES, DEFAULT_SETTINGS.lyrics.karaokeStyle)
  }
}

/** Validates a persisted settings document against the current schema. */
export function mergeSettings(saved: unknown): Settings {
  const d = DEFAULT_SETTINGS
  if (!isObj(saved)) return d
  const hk = isObj(saved.hotkeys) ? saved.hotkeys : {}
  const hotkeys = { ...d.hotkeys }
  const taken = new Set(Object.values(hk).filter((v): v is string => typeof v === 'string').map((v) => v.toLowerCase()))
  for (const action of Object.keys(d.hotkeys) as HotkeyAction[]) {
    if (typeof hk[action] === 'string') hotkeys[action] = hk[action] as string
    // An action added in an update must not grab a combination the user already gave to another one
    else if (taken.has(hotkeys[action].toLowerCase())) hotkeys[action] = ''
  }
  const isl = isObj(saved.island) ? saved.island : {}
  const lyr = isObj(saved.lyrics) ? saved.lyrics : {}
  const trim = isObj(saved.serviceTrim) ? saved.serviceTrim : {}
  return {
    wallpaper: wallpaper(saved.wallpaper),
    wallpaperBlur: num(saved.wallpaperBlur, d.wallpaperBlur, 0, 60),
    wallpaperDim: num(saved.wallpaperDim, d.wallpaperDim, 0, 0.9),
    accent: typeof saved.accent === 'string' && HEX.test(saved.accent) ? saved.accent : 'auto',
    waveColor: typeof saved.waveColor === 'string' && HEX.test(saved.waveColor) ? saved.waveColor : 'accent',
    island: {
      enabled: bool(isl.enabled, d.island.enabled),
      expandOn: oneOf(isl.expandOn, ['hover', 'click'] as const, d.island.expandOn),
      visibility: oneOf(isl.visibility, ['always', 'background'] as const, d.island.visibility),
      showOnTrackChange: bool(isl.showOnTrackChange, d.island.showOnTrackChange),
      hideInFullscreen: bool(isl.hideInFullscreen, d.island.hideInFullscreen),
      monitor: typeof isl.monitor === 'string' && isl.monitor ? isl.monitor : null,
      position:
        isObj(isl.position) && Number.isFinite(isl.position.x) && Number.isFinite(isl.position.y)
          ? { x: Math.round(isl.position.x as number), y: Math.round(isl.position.y as number) }
          : null,
      locked: bool(isl.locked, d.island.locked),
      transparency: num(isl.transparency, d.island.transparency, 0, ISLAND_MAX_TRANSPARENCY),
      progress: oneOf(isl.progress, ISLAND_PROGRESS_STYLES, d.island.progress),
    },
    lyrics: {
      ambientBg: bool(lyr.ambientBg, d.lyrics.ambientBg),
      wordSync: bool(lyr.wordSync, d.lyrics.wordSync),
      effects: bool(lyr.effects, d.lyrics.effects),
      semantic: bool(lyr.semantic, d.lyrics.semantic),
      notifications: bool(lyr.notifications, d.lyrics.notifications),
      particles: bool(lyr.particles, d.lyrics.particles),
      particleStyle: oneOf(lyr.particleStyle, PARTICLE_STYLES, d.lyrics.particleStyle),
      particleLevel: oneOf(lyr.particleLevel, PARTICLE_LEVELS, d.lyrics.particleLevel),
      karaokeStyle: readKaraokeStyle(lyr.karaokeStyle),
      textSize: oneOf(lyr.textSize, LYRIC_SIZES, d.lyrics.textSize),
      centered: bool(lyr.centered, d.lyrics.centered),
    },
    hotkeys,
    hotkeysEnabled: bool(saved.hotkeysEnabled, d.hotkeysEnabled),
    closeToTray: bool(saved.closeToTray, d.closeToTray),
    broadcastStatus: bool(saved.broadcastStatus, d.broadcastStatus),
    waveComments: bool(saved.waveComments, d.waveComments),
    crossfade: Math.round(num(saved.crossfade, d.crossfade, 0, 12)),
    lowPower: bool(saved.lowPower, d.lowPower),
    queueEffect: oneOf(saved.queueEffect, QUEUE_EFFECTS, d.queueEffect),
    normalizeVolume: bool(saved.normalizeVolume, d.normalizeVolume),
    serviceTrim: {
      vk: num(trim.vk, 0, -12, 0),
      sc: num(trim.sc, 0, -12, 0),
      spotify: num(trim.spotify, 0, -12, 0),
      youtube: num(trim.youtube, 0, -12, 0),
    },
  }
}

interface SettingsState extends Settings {
  loaded: boolean
  update(patch: Partial<Settings>): void
  updateIsland(patch: Partial<IslandSettings>): void
  updateLyrics(patch: Partial<LyricsSettings>): void
}

const saver = debouncedSaver('settings', 400)

const pick = (s: SettingsState): Settings => ({
  wallpaper: s.wallpaper,
  wallpaperBlur: s.wallpaperBlur,
  wallpaperDim: s.wallpaperDim,
  accent: s.accent,
  waveColor: s.waveColor,
  island: s.island,
  lyrics: s.lyrics,
  hotkeys: s.hotkeys,
  hotkeysEnabled: s.hotkeysEnabled,
  closeToTray: s.closeToTray,
  broadcastStatus: s.broadcastStatus,
  waveComments: s.waveComments,
  crossfade: s.crossfade,
  lowPower: s.lowPower,
  queueEffect: s.queueEffect,
  normalizeVolume: s.normalizeVolume,
  serviceTrim: s.serviceTrim,
})

export const useSettings = create<SettingsState>((set, get) => ({
  ...DEFAULT_SETTINGS,
  loaded: false,
  update(patch) {
    set(patch)
    saver.save(pick(get()))
  },
  updateIsland(patch) {
    set({ island: { ...get().island, ...patch } })
    saver.save(pick(get()))
  },
  updateLyrics(patch) {
    set({ lyrics: { ...get().lyrics, ...patch } })
    saver.save(pick(get()))
  },
}))

export function currentSettings(): Settings {
  return pick(useSettings.getState())
}

export async function initSettings() {
  const saved = await loadJSON<unknown>('settings')
  useSettings.setState({ ...mergeSettings(saved), loaded: true })
}
