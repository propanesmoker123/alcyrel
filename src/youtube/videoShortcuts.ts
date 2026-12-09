import type { YtVideoFormat } from './types'

export type VideoStageKeyAction = 'fullscreen' | 'theater' | 'captions' | 'mute' | 'audio-only'
export type YtQualityPreference = 'auto' | number

export const PLAYBACK_SPEED_OPTIONS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const

export interface KeyEventLike {
  key: string
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
  defaultPrevented?: boolean
  target?: {
    tagName?: string
    isContentEditable?: boolean
  } | null
}

export function resolveVideoStageKeyAction(e: KeyEventLike): VideoStageKeyAction | null {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return null
  const t = e.target
  if (t) {
    const tag = t.tagName?.toUpperCase()
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable) {
      return null
    }
  }
  if (e.key === 'f' || e.key === 'F' || e.key === 'а' || e.key === 'А') {
    return 'fullscreen'
  }
  if (e.key === 't' || e.key === 'T' || e.key === 'е' || e.key === 'Е') {
    return 'theater'
  }
  if (e.key === 'c' || e.key === 'C' || e.key === 'с' || e.key === 'С') {
    return 'captions'
  }
  if (e.key === 'm' || e.key === 'M' || e.key === 'ь' || e.key === 'Ь') {
    return 'mute'
  }
  if (e.key === 'a' || e.key === 'A' || e.key === 'ф' || e.key === 'Ф') {
    return 'audio-only'
  }
  return null
}

export function formatPlaybackSpeedLabel(rate: number): string {
  if (!Number.isFinite(rate) || Math.abs(rate - 1) < 0.005) return 'Обычная'
  return `${Number(rate.toFixed(2))}x`
}

export interface ResolvedActiveVideoFormat {
  url: string | null
  qualityLabel: string | null
  height: number
  summaryLabel: string
  badge: '4K' | 'HD' | null
}

function parseLabelHeight(label: string | null | undefined): number {
  if (!label) return 0
  const m = /^(\d+)/.exec(label.trim())
  return m ? Number(m[1]) : 0
}

function computeQualityBadge(height: number): '4K' | 'HD' | null {
  if (height >= 2160) return '4K'
  if (height >= 720) return 'HD'
  return null
}

export function resolveActiveVideoFormat(
  formats: YtVideoFormat[],
  defaultUrl: string | null,
  defaultQuality: string | null,
  preference: YtQualityPreference,
): ResolvedActiveVideoFormat {
  if (preference !== 'auto' && formats.length > 0) {
    const chosen =
      formats.find((f) => f.height === preference) ??
      formats.find((f) => f.height < preference) ??
      formats[formats.length - 1]!
    return {
      url: chosen.url,
      qualityLabel: chosen.qualityLabel,
      height: chosen.height,
      summaryLabel: chosen.qualityLabel,
      badge: computeQualityBadge(chosen.height),
    }
  }

  const matchedDefault = defaultUrl ? formats.find((f) => f.url === defaultUrl) : undefined
  const label = matchedDefault?.qualityLabel ?? defaultQuality ?? formats[0]?.qualityLabel ?? null
  const url = defaultUrl ?? formats[0]?.url ?? null
  const height = matchedDefault?.height ?? parseLabelHeight(label)
  return {
    url,
    qualityLabel: label,
    height,
    summaryLabel: label ? `Автонастройка (${label})` : 'Автонастройка',
    badge: computeQualityBadge(height),
  }
}
