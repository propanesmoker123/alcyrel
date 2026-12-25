import { chooseEffect, type Concrete } from '../lib/effectChoice'
import { KARAOKE_STYLES, type KaraokeStyle, type LyricsSettings } from '../lib/settings'
import type { Lyrics } from '../vk/models'
import type { WordFx } from './effects'
import { providerCues } from './offset'
import { buildLineWords, estimateTrackCharRateMs, type TimedWord } from './timing'

/** Resolve each row independently: exact word/phrase timestamps always win.
 * Estimates are a display aid only; never save them back into the lyrics cache. */
export function karaokeCues({ synced, lines }: Lyrics, wordSync: boolean, vocal?: Float32Array | null): TimedWord[][] {
  if (!synced) return []
  const cues = providerCues(lines)
  if (!wordSync) return cues

  let rate: number | undefined
  return cues.map((exact, i) => {
    if (exact.length) return exact
    const line = lines[i]!
    const start = line.begin
    if (start === undefined || !Number.isFinite(start) || !/[\p{L}\p{N}]/u.test(line.text)) return []
    const next = lines[i + 1]?.begin
    rate ??= estimateTrackCharRateMs(lines)
    const words = buildLineWords(line, next, rate, vocal)
    // Keep known word starts even when the provider omitted the final end.
    if (line.words?.length) return words
    // The estimator has minimum display times. Fit even a rapid, short
    // phrase inside its own row instead of clipping the last words on advance.
    const limit = Math.min(
      line.end !== undefined && line.end > start ? line.end : Infinity,
      next !== undefined && next > start ? next : Infinity,
    )
    const end = words.at(-1)!.end
    if (end <= limit) return words
    const scale = (limit - start) / (end - start)
    return words.map(({ text, begin, end }) => ({
      text, begin: start + (begin - start) * scale, end: Math.min(limit, start + (end - start) * scale),
    }))
  })
}

type ManualKaraokeStyle = Concrete<KaraokeStyle>

export interface KaraokeLook {
  track: string | null
  preference: KaraokeStyle
  style: ManualKaraokeStyle | undefined
}

/** Resolve the look once on a song or preference change; timing and motion are independent. */
export function resolveKaraokeLook(
  previous: KaraokeLook | undefined,
  track: KaraokeLook['track'],
  preference: KaraokeStyle,
  random = Math.random,
): KaraokeLook {
  if (previous?.track === track && previous.preference === preference) return previous
  const style = preference !== 'auto' ? preference
    : track === null ? undefined : chooseEffect(KARAOKE_STYLES, 'auto', random)
  return { track, preference, style }
}

const sparkKinds: Partial<Record<KaraokeStyle, WordFx>> = {
  comet: 'velocity', orbit: 'gleam', neon: 'intox', prism: 'frost', spectrum: 'ripple', bloom: 'haze',
}

export function sparkForWord(style: KaraokeStyle, index: number) {
  return index % 2 === 0 ? sparkKinds[style] : undefined
}

export function hasWordSparks(style: KaraokeStyle) {
  return sparkKinds[style] !== undefined
}

/** Minimum visible span for inline semantic artwork so short words (e.g. «сон») stay readable. */
export const MIN_MOTIF_DURATION_MS = 1650
/** Gentle pre-roll before a motif word starts so trailing line words aren't clipped. */
export const MOTIF_ANTICIPATION_MS = 220
/** Short tail after the word ends so the illustration glides out instead of snapping away. */
export const MOTIF_LINGER_MS = 450

export function motifWindow(word: TimedWord, lineBeginMs?: number): { begin: number; end: number } {
  const floor = lineBeginMs !== undefined && Number.isFinite(lineBeginMs) ? lineBeginMs : 0
  const begin = Math.max(floor, word.begin - MOTIF_ANTICIPATION_MS)
  const end = Math.max(word.end + MOTIF_LINGER_MS, begin + MIN_MOTIF_DURATION_MS)
  return { begin, end }
}

export function motifProgressAt(word: TimedWord, nowMs: number, lineBeginMs?: number): number {
  const { begin, end } = motifWindow(word, lineBeginMs)
  if (nowMs <= begin || end <= begin) return 0
  if (nowMs >= end) return 1
  return (nowMs - begin) / (end - begin)
}

/** Unchanged endpoints are already painted. Check both times, so a seek in
 * either direction and overlapping held notes still update every crossed cue. */
export function needsWordPaint(word: TimedWord, previous: number | null, now: number) {
  return previous === null || (Math.max(previous, now) > word.begin && Math.min(previous, now) < word.end)
}

export function needsMotifPaint(
  word: TimedWord,
  previous: number | null,
  now: number,
  lineBeginMs?: number,
) {
  const { begin, end } = motifWindow(word, lineBeginMs)
  return previous === null || (Math.max(previous, now) > begin && Math.min(previous, now) < end)
}

export function activeKaraokeStyle(
  config: Pick<LyricsSettings, 'wordSync' | 'effects'>,
  synced: boolean,
  still: boolean,
  style: ManualKaraokeStyle | undefined,
): ManualKaraokeStyle | undefined {
  return synced && !still && config.effects && config.wordSync ? style : undefined
}

/** Keep the original held-note curve and exact timing boundaries in every style. */
export function visualWordProgress(progress: number, durationMs: number) {
  if (progress <= 0 || progress >= 1 || durationMs <= 320) return progress
  const hold = Math.min(1, (durationMs - 320) / 520) * 0.45
  const ease = 0.5 - 0.5 * Math.cos(Math.PI * Math.pow(progress, 1.08))
  return progress * (1 - hold) + ease * hold
}

/** Avoid touching all completed / upcoming words on every frame. Also handles reverse seeks. */
export function paintWord(
  el: HTMLElement,
  progress: number,
  active: boolean,
  lit: boolean,
  motifProgress?: number,
) {
  const wasLit = el.dataset.wordLit === 'true'
  const value = progress <= 0 ? '' : progress >= 1 ? '1' : progress.toFixed(4)
  if (el.style.getPropertyValue('--progress') !== value) {
    if (value) el.style.setProperty('--progress', value)
    else el.style.removeProperty('--progress')
  }
  if ((el.dataset.wordActive === 'true') !== active) {
    if (active) el.dataset.wordActive = 'true'
    else delete el.dataset.wordActive
  }

  const hasMotif = Boolean(el.dataset.motif)
  if (hasMotif || motifProgress !== undefined || el.dataset.motifActive) {
    const motifActive =
      motifProgress !== undefined
        ? hasMotif && motifProgress > 0 && motifProgress < 1
        : hasMotif && active
    const motifVal =
      motifProgress !== undefined && motifActive ? motifProgress.toFixed(4) : ''
    if (el.style.getPropertyValue('--motif-p') !== motifVal) {
      if (motifVal) el.style.setProperty('--motif-p', motifVal)
      else el.style.removeProperty('--motif-p')
    }
    if ((el.dataset.motifActive === 'true') !== motifActive) {
      if (motifActive) el.dataset.motifActive = 'true'
      else delete el.dataset.motifActive
    }
  }

  if (wasLit === lit) return false
  if (lit) el.dataset.wordLit = 'true'
  else delete el.dataset.wordLit
  return lit
}

/** Sample a single deliberate sweep in the picker, with a short rest between phrases. */
export function previewProgress(ms: number) {
  const phase = ms % 3200
  const raw = Math.max(0, Math.min(1, (phase - 320) / 2100))
  return visualWordProgress(raw, 2100)
}
