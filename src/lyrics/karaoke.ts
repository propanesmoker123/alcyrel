import type { KaraokeStyle, LyricsSettings } from '../lib/settings'
import type { WordFx } from './effects'
import type { TimedWord } from './timing'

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
  config: Pick<LyricsSettings, 'karaokeStyle' | 'wordSync' | 'effects'>,
  synced: boolean,
  still: boolean,
): KaraokeStyle | undefined {
  return synced && !still && config.effects && config.wordSync
    ? config.karaokeStyle : undefined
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
