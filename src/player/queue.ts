export type RepeatMode = 'off' | 'all' | 'one'

/**
 * Immutable play queue. `items` holds the tracks, `order` maps play positions to item
 * indices (natural or shuffled), `pos` is the current play position inside `order`.
 */
export interface QueueState<T> {
  items: T[]
  order: number[]
  pos: number
  shuffle: boolean
  repeat: RepeatMode
}

function shuffled(indices: number[], rnd: () => number): number[] {
  const a = [...indices]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

/** Puts `first` at position 0 and shuffles the rest. */
function shuffledAround(count: number, first: number, rnd: () => number): number[] {
  const rest = Array.from({ length: count }, (_, i) => i).filter((i) => i !== first)
  return [first, ...shuffled(rest, rnd)]
}

export function createQueue<T>(items: T[], startIndex: number, shuffle: boolean, repeat: RepeatMode, rnd: () => number = Math.random): QueueState<T> {
  const start = items.length && Number.isFinite(startIndex)
    ? Math.min(Math.max(Math.trunc(startIndex), 0), items.length - 1) : 0
  if (shuffle && items.length) {
    return { items, order: shuffledAround(items.length, start, rnd), pos: 0, shuffle, repeat }
  }
  return { items, order: items.map((_, i) => i), pos: start, shuffle, repeat }
}

export function current<T>(q: QueueState<T>): T | null {
  const idx = q.order[q.pos]
  return idx === undefined ? null : q.items[idx]
}

/** Walks `step` positions at a time looking for a playable track; wraps only when `wrap` is set. */
function seek<T>(q: QueueState<T>, step: 1 | -1, wrap: boolean, isPlayable: (t: T) => boolean): QueueState<T> | null {
  const n = q.order.length
  for (let i = 1; i <= n; i++) {
    let p = q.pos + step * i
    if (p < 0 || p >= n) {
      if (!wrap) return null
      p = ((p % n) + n) % n
    }
    if (isPlayable(q.items[q.order[p]])) return { ...q, pos: p }
  }
  return null
}

export function next<T>(q: QueueState<T>, isPlayable: (t: T) => boolean, manual: boolean): QueueState<T> | null {
  if (q.order.length === 0) return null
  const cur = current(q)
  if (q.repeat === 'one' && !manual && cur !== null && isPlayable(cur)) return q
  return seek(q, 1, q.repeat !== 'off', isPlayable)
}

export function prev<T>(q: QueueState<T>, isPlayable: (t: T) => boolean): QueueState<T> | null {
  if (q.order.length === 0) return null
  return seek(q, -1, q.repeat !== 'off', isPlayable)
}

export interface Around<T> {
  prev: T | null
  next: T | null
}

/** What a manual «next» and «previous» would go to — what a swipe shows beside the current item. */
export function around<T>(q: QueueState<T>, isPlayable: (t: T) => boolean): Around<T> {
  const n = next(q, isPlayable, true)
  const p = prev(q, isPlayable)
  return { prev: p && p.pos !== q.pos ? current(p) : null, next: n && n.pos !== q.pos ? current(n) : null }
}

export function setShuffle<T>(q: QueueState<T>, on: boolean, rnd: () => number = Math.random): QueueState<T> {
  const curIdx = q.order[q.pos]
  if (curIdx === undefined) return { ...q, shuffle: on }
  if (on) return { ...q, order: shuffledAround(q.items.length, curIdx, rnd), pos: 0, shuffle: true }
  const order = q.items.map((_, i) => i)
  return { ...q, order, pos: curIdx, shuffle: false }
}

export function insertNext<T>(q: QueueState<T>, items: T[]): QueueState<T> {
  const base = q.items.length
  const added = items.map((_, i) => base + i)
  const at = q.order.length ? q.pos + 1 : 0
  const order = [...q.order.slice(0, at), ...added, ...q.order.slice(at)]
  return { ...q, items: [...q.items, ...items], order }
}

export function append<T>(q: QueueState<T>, items: T[]): QueueState<T> {
  const base = q.items.length
  return { ...q, items: [...q.items, ...items], order: [...q.order, ...items.map((_, i) => base + i)] }
}

/** Inserts `item` at play position `orderPos` (clamped), shifting `pos` if inserted at or before current. */
export function insertAt<T>(q: QueueState<T>, item: T, orderPos: number): QueueState<T> {
  const at = Math.max(0, Math.min(Math.trunc(orderPos), q.order.length))
  const idx = q.items.length
  const order = [...q.order.slice(0, at), idx, ...q.order.slice(at)]
  const pos = at <= q.pos ? q.pos + 1 : q.pos
  return { ...q, items: [...q.items, item], order, pos }
}

export function removeAt<T>(q: QueueState<T>, orderPos: number): QueueState<T> {
  const removed = q.order[orderPos]
  if (removed === undefined) return q
  const items = q.items.filter((_, i) => i !== removed)
  const order = q.order.filter((_, i) => i !== orderPos).map((i) => i > removed ? i - 1 : i)
  let pos = q.pos
  if (orderPos < q.pos) pos -= 1
  pos = Math.min(pos, Math.max(order.length - 1, 0))
  return { ...q, items, order, pos }
}

/** Where a position ends up after a move. Swapping from/to gives the inverse for drag previews. */
export function movedPosition(index: number, from: number, to: number): number {
  if (index === from) return to
  if (index > from && index <= to) return index - 1
  if (index < from && index >= to) return index + 1
  return index
}

export function move<T>(q: QueueState<T>, from: number, to: number): QueueState<T> {
  const n = q.order.length
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= n || to < 0 || to >= n || from === to) return q
  const order = [...q.order]
  const [moved] = order.splice(from, 1)
  order.splice(to, 0, moved)
  return { ...q, order, pos: movedPosition(q.pos, from, to) }
}

/** Moves the track at `orderPos` (upcoming or already played) to play right after the current one. */
export function moveNext<T>(q: QueueState<T>, orderPos: number): QueueState<T> {
  if (orderPos === q.pos) return q
  return move(q, orderPos, orderPos > q.pos ? q.pos + 1 : q.pos)
}

export function upcoming<T>(q: QueueState<T>): T[] {
  return q.order.slice(q.pos + 1).map((i) => q.items[i])
}

/** Refill checks need a handful of playable tracks, not a copy of the entire tail. */
export function hasUpcoming<T>(q: QueueState<T>, playable: (track: T) => boolean, minimum: number): boolean {
  let count = 0
  for (let pos = q.pos + 1; pos < q.order.length && count < minimum; pos++) {
    if (playable(q.items[q.order[pos]])) count++
  }
  return count >= minimum
}

/** The whole queue in play order, each track marked as already played, playing now or still to come. */
export function allInOrder<T>(q: QueueState<T>): { orderPos: number; item: T; part: 'played' | 'current' | 'next' }[] {
  return q.order.map((i, orderPos) => ({ orderPos, item: q.items[i], part: orderPos < q.pos ? 'played' : orderPos === q.pos ? 'current' : 'next' }))
}

/** Keeps everything up to and including the current track, dropping all upcoming tracks. */
export function clearUpcoming<T>(q: QueueState<T>): QueueState<T> {
  if (q.pos >= q.order.length - 1) return q
  const keptIndices = q.order.slice(0, q.pos + 1)
  const items = keptIndices.map((i) => q.items[i])
  const order = items.map((_, i) => i)
  return { ...q, items, order, pos: Math.min(q.pos, Math.max(0, order.length - 1)) }
}

/** Shuffles only the tracks after the current position, leaving history and current track untouched. */
export function shuffleUpcoming<T>(q: QueueState<T>, rnd: () => number = Math.random): QueueState<T> {
  const tail = q.order.slice(q.pos + 1)
  if (tail.length < 2) return q
  return { ...q, order: [...q.order.slice(0, q.pos + 1), ...shuffled(tail, rnd)] }
}

/** Removes duplicate upcoming tracks (matching `keyOf` with the current track or an earlier upcoming track). */
export function dedupeUpcoming<T>(q: QueueState<T>, keyOf: (t: T) => string): { queue: QueueState<T>; removed: number } {
  const seen = new Set<string>()
  const cur = current(q)
  if (cur !== null) seen.add(keyOf(cur))
  const keepPositions: number[] = []
  let removed = 0
  for (let p = 0; p < q.order.length; p++) {
    if (p <= q.pos) {
      keepPositions.push(p)
      continue
    }
    const k = keyOf(q.items[q.order[p]])
    if (seen.has(k)) {
      removed++
      continue
    }
    seen.add(k)
    keepPositions.push(p)
  }
  if (!removed) return { queue: q, removed: 0 }
  const keptItemOrder = keepPositions.map((p) => q.order[p])
  const items = keptItemOrder.map((i) => q.items[i])
  const order = items.map((_, i) => i)
  return { queue: { ...q, items, order, pos: q.pos }, removed }
}
