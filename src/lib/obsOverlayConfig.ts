export const OBS_OVERLAY_STYLES = ['island', 'card', 'minimal'] as const
export type ObsOverlayStyle = (typeof OBS_OVERLAY_STYLES)[number]

export const OBS_DISPLAY_MODES = ['always', 'onChange'] as const
export type ObsDisplayMode = (typeof OBS_DISPLAY_MODES)[number]

export const OBS_DEFAULT_PORT = 47312
export const OBS_MIN_PORT = 1024
export const OBS_MAX_PORT = 65535
export const OBS_MAX_HIDE_ON_PAUSE_SEC = 300
export const OBS_DEFAULT_ACCENT = '#a855f7'

export interface ObsOverlaySettings {
  enabled: boolean
  port: number
  style: ObsOverlayStyle
  displayMode: ObsDisplayMode
  showPlatform: boolean
  showBrand: boolean
  hideOnPauseSec: number
}

export const DEFAULT_OBS_OVERLAY: ObsOverlaySettings = {
  enabled: false,
  port: OBS_DEFAULT_PORT,
  style: 'island',
  displayMode: 'always',
  showPlatform: true,
  showBrand: true,
  hideOnPauseSec: 0,
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const oneOf = <T extends string>(v: unknown, options: readonly T[], fallback: T): T =>
  options.includes(v as T) ? (v as T) : fallback

export function obsOverlayUrls(port: number): { url: string; jsonUrl: string; txtUrl: string } {
  const safePort =
    typeof port === 'number' && Number.isFinite(port) && Math.round(port) > 0
      ? Math.min(OBS_MAX_PORT, Math.max(OBS_MIN_PORT, Math.round(port)))
      : OBS_DEFAULT_PORT
  const base = `http://127.0.0.1:${safePort}`
  return {
    url: `${base}/overlay`,
    jsonUrl: `${base}/now-playing.json`,
    txtUrl: `${base}/now-playing.txt`,
  }
}

export function sanitizeObsOverlaySettings(raw: unknown): ObsOverlaySettings {
  const d = DEFAULT_OBS_OVERLAY
  if (!isObj(raw)) return { ...d }
  const rawPort = typeof raw.port === 'number' && Number.isFinite(raw.port) ? Math.round(raw.port) : d.port
  const port = rawPort <= 0 ? d.port : Math.min(OBS_MAX_PORT, Math.max(OBS_MIN_PORT, rawPort))
  const rawHide =
    typeof raw.hideOnPauseSec === 'number' && Number.isFinite(raw.hideOnPauseSec)
      ? Math.round(raw.hideOnPauseSec)
      : d.hideOnPauseSec
  const hideOnPauseSec = Math.min(OBS_MAX_HIDE_ON_PAUSE_SEC, Math.max(0, rawHide))
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : d.enabled,
    port,
    style: oneOf(raw.style, OBS_OVERLAY_STYLES, d.style),
    displayMode: oneOf(raw.displayMode, OBS_DISPLAY_MODES, d.displayMode),
    showPlatform: typeof raw.showPlatform === 'boolean' ? raw.showPlatform : d.showPlatform,
    showBrand: typeof raw.showBrand === 'boolean' ? raw.showBrand : d.showBrand,
    hideOnPauseSec,
  }
}

export function obsRecommendedSize(style: ObsOverlayStyle): { width: number; height: number } {
  switch (style) {
    case 'card':
      return { width: 960, height: 272 }
    case 'minimal':
      return { width: 920, height: 192 }
    case 'island':
    default:
      return { width: 920, height: 220 }
  }
}
