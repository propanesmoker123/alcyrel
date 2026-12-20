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

/** Unchanged endpoints are already painted. Check both times, so a seek in
 * either direction and overlapping held notes still update every crossed cue. */
export function needsWordPaint(word: TimedWord, previous: number | null, now: number) {
  return previous === null || (Math.max(previous, now) > word.begin && Math.min(previous, now) < word.end)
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
export function paintWord(el: HTMLElement, progress: number, active: boolean, lit: boolean) {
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
