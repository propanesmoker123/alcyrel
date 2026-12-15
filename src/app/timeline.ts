/** Absolute seconds, m:ss, h:mm:ss, or a signed delta from the position at
 * the moment the editor opened. Reject invalid input instead of seeking. */
export function parseSeekTime(text: string, duration: number, origin: number): number | null {
  if (!Number.isFinite(duration) || duration <= 0) return null
  const match = /^([+\-−]?)(\d{1,6}(?::[0-5]\d){0,2})(?:[.,](\d{1,3}))?$/.exec(text.trim())
  if (!match) return null
  const [, sign, clock, fraction] = match
  const whole = clock.split(':').reduce((seconds, field) => seconds * 60 + Number(field), 0)
  const amount = whole + (fraction ? Number('0.' + fraction) : 0)
  const target = sign ? origin + (sign === '+' ? amount : -amount) : amount
  return target >= 0 && target <= duration ? target : null
}

export interface Chapter {
  startSec: number
  title: string
}

export function orderedChapters(chapters: readonly Chapter[] | undefined, duration: number) {
  if (!chapters?.length || !Number.isFinite(duration) || duration <= 0) return []
  const starts = new Set<number>()
  const ordered: Chapter[] = []
  for (const { startSec, title } of chapters) {
    if (!Number.isFinite(startSec) || startSec < 0 || startSec >= duration || starts.has(startSec)) continue
    starts.add(startSec)
    ordered.push({ startSec, title: title?.trim() ?? '' })
  }
  return ordered.sort((a, b) => a.startSec - b.startSec)
}

export function chapterAt(cues: readonly Chapter[], seconds: number) {
  let lo = 0
  let hi = cues.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (cues[mid].startSec <= seconds) lo = mid + 1
    else hi = mid
  }
  return lo - 1
}

/** Thin out only decorative ticks. All real starts remain navigable. */
export function chapterMarkers(cues: readonly Chapter[], duration: number, width: number) {
  if (!(duration > 0) || !(width > 0)) return []
  const spacing = Math.max(10 / width, 1 / 80)
  const markers: number[] = []
  let previous = 0
  for (const { startSec } of cues) {
    const ratio = startSec / duration
    if (ratio - previous < spacing || ratio > 1 - spacing) continue
    markers.push(ratio)
    previous = ratio
  }
  return markers
}
