import type { QueueEffect } from '../lib/settings'

export const ROW = 48
export const GROUP = 22
export const HEADER = 50
export const VIRTUAL_THRESHOLD = 60
const OVERSCAN = 10

// In order: a heading at index 0, one at the current song, and one after it.
// The first two share one heading when playback is at the start.
export function queueOffset(index: number, pos: number): number {
  if (!index) return 0
  const headings = 1 + Number(pos > 0 && index > pos) + Number(index > pos + 1)
  return index * ROW + headings * GROUP
}

export function rowTop(index: number, pos: number) {
  return queueOffset(index + 1, pos) - ROW
}

export function currentAnchor(pos: number, compact = false) {
  // A mini panel has room for the current song and its successor, not a played row.
  if (compact) return queueOffset(pos, pos)
  return pos <= 1 ? 0 : rowTop(pos - 1, pos)
}

// Editing and shuffle replace the play order separately from the original
// items. Retain four bytes per entry, not thousands of derived React keys,
// only for as long as that specific items array is reachable.
const occurrences = new WeakMap<readonly { key: string }[], Uint32Array>()

export function queueOrdinals(items: readonly { key: string }[]) {
  const cached = occurrences.get(items)
  if (cached?.length === items.length) return cached
  const seen = new Map<string, number>()
  const ordinals = new Uint32Array(items.length)
  for (let i = 0; i < items.length; i++) {
    const key = items[i].key
    const n = seen.get(key) ?? 0
    ordinals[i] = n
    seen.set(key, n + 1)
  }
  occurrences.set(items, ordinals)
  return ordinals
}

interface QueueLength {
  duration: number
  isLive?: boolean
  playable?: boolean
}

/** Do not display a bogus total if a playable source has no finite end.
 * The current recording can still get a measured duration from the player. */
export function canEstimateTail(items: readonly QueueLength[], order: readonly number[], pos: number) {
  const active = items[order[pos]]
  if (!active || active.isLive) return false
  for (let i = pos + 1; i < order.length; i++) {
    const next = items[order[i]]
    if (!next?.playable) continue
    if (next.isLive || !Number.isFinite(next.duration) || next.duration <= 0) return false
  }
  return true
}

export function remainingMinutes(tail: number | null, duration: number, position: number) {
  if (tail === null || !Number.isFinite(tail) || !Number.isFinite(duration) || duration <= 0 ||
    !Number.isFinite(position)) return null
  return Math.ceil((tail + Math.max(0, duration - Math.max(0, position))) / 60)
}

export interface QueueBookmark {
  pos: number
  top: number
  height: number
  screen: number
}

/** Use the exact same scroll buckets for the very first paint and live scrolls.
 * A far-away saved search must not briefly mount the now-playing neighbourhood. */
export function queueViewport(scrollTop: number, height: number) {
  // A one-row bucket leaves the ten-row margin intact even at a fast flick.
  return { top: Math.floor(Math.max(0, scrollTop) / ROW) * ROW, height }
}

export function initialQueueViewport(pos: number, screen: number, saved?: QueueBookmark, compact = false) {
  if (compact || !saved || saved.pos !== pos) return queueViewport(currentAnchor(pos, compact), screen)
  const height = saved.screen === screen && saved.height > 0 ? saved.height : screen
  return queueViewport(saved.top, height)
}

/** Fixed heights let us jump straight into a long queue without measuring all the preceding rows. */
export function queueWindow(count: number, top: number, height: number) {
  if (count <= VIRTUAL_THRESHOLD) return { start: 0, end: count }
  // At most three headings, regardless of the number of tracks.
  const start = Math.max(0, Math.min(count, Math.floor((top - GROUP * 3) / ROW)) - OVERSCAN)
  const end = Math.min(count, Math.ceil((top + height) / ROW) + OVERSCAN)
  return { start, end }
}

/** Hit-test in the original order, independent of how the group headings move during a drag. */
export function queueSlot(centerY: number, pos: number, count: number) {
  let lo = 0
  let hi = count - 1
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    const boundary = (rowTop(mid, pos) + rowTop(mid + 1, pos) + ROW) / 2
    if (centerY < boundary) hi = mid
    else lo = mid + 1
  }
  return lo
}

const AUTOMATIC = ['wave', 'vinyl', 'aurora', 'stars'] as const

/** Stable per song, rather than choosing a new effect on every render or play/pause. */
export function queueEffectFor(effect: QueueEffect, key: string, still: boolean) {
  if (still) return 'off'
  if (effect !== 'auto') return effect
  let hash = 0
  for (let i = 0; i < key.length; i++) hash = (Math.imul(hash, 31) + key.charCodeAt(i)) >>> 0
  return AUTOMATIC[hash % AUTOMATIC.length]
}
