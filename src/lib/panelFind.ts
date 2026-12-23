/** Matches Ctrl/Cmd+F regardless of physical `code`, keyboard layout (`а`), or synthetic `keyCode` (`VK_F = 70`). */
export function isFindKey(e: { code?: string; key?: string; keyCode?: number; which?: number }): boolean {
  if (e.code === 'KeyF') return true
  if (e.keyCode === 70 || e.which === 70) return true
  const k = e.key?.toLowerCase()
  return k === 'f' || k === 'а'
}

/** A local, literal match. Strip Latin accents, but keep Cyrillic й distinct from и. */
export function foldForFind(value: string) {
  return value.normalize('NFKD').toLowerCase()
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .normalize('NFC').replaceAll('ё', 'е')
    .replace(/[\p{P}\p{Z}\p{C}\s]+/gu, ' ').trim()
}

export interface FindPlan {
  start: number
  end: number
  accepts: (index: number) => boolean
}

/** Positions, not track IDs: two copies of a song are two separate destinations. */
export function firstAtOrAfter(hits: readonly number[], origin: number) {
  if (!hits.length) return -1
  let lo = 0
  let hi = hits.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (hits[mid] < origin) lo = mid + 1
    else hi = mid
  }
  return lo === hits.length ? 0 : lo
}

/** Scan short lists directly. Yield on large lists so typing and audio stay responsive.
 * Publish one complete sequence; never let a cancelled scan update the visible count. */
export function runFind(plan: FindPlan, done: (hits: number[]) => void, clock = () => performance.now()) {
  const hits: number[] = []
  let current = plan.start
  let timer: ReturnType<typeof setTimeout> | undefined
  const visit = () => {
    const until = clock() + 3
    do {
      const stop = Math.min(plan.end, current + 96)
      for (; current < stop; current++) if (plan.accepts(current)) hits.push(current)
    } while (current < plan.end && clock() < until)
    if (current === plan.end) done(hits)
    else timer = setTimeout(visit, 0)
  }
  visit()
  return () => { if (timer !== undefined) clearTimeout(timer) }
}
