import { describe, expect, test } from 'vitest'
import { allInOrder, append, around, clearUpcoming, createQueue, current, dedupeUpcoming, hasUpcoming, insertNext, move, movedPosition, moveNext, next, prev, removeAt, setShuffle, shuffleUpcoming, upcoming } from './queue'

const ok = () => true

describe('around', () => {
  test('what a manual next and previous would go to, skipping the unplayable, wrapping only on repeat', () => {
    const playable = (t: string) => t !== 'x'
    expect(around(createQueue(['a', 'b', 'c'], 1, false, 'off'), playable)).toEqual({ prev: 'a', next: 'c' })
    expect(around(createQueue(['a', 'x', 'c'], 0, false, 'off'), playable)).toEqual({ prev: null, next: 'c' })
    expect(around(createQueue(['a', 'b', 'c'], 2, false, 'all'), playable)).toEqual({ prev: 'b', next: 'a' })
    expect(around(createQueue(['a'], 0, false, 'all'), playable)).toEqual({ prev: null, next: null })
  })
})

describe('createQueue', () => {
  test('starts at the requested index in natural order', () => {
    const q = createQueue(['a', 'b', 'c'], 1, false, 'off')
    expect(current(q)).toBe('b')
    expect(q.order).toEqual([0, 1, 2])
    expect(upcoming(q)).toEqual(['c'])
  })

  test('does not create holes or an invalid cursor for a malformed index', () => {
    for (const index of [NaN, Infinity, -Infinity, 1.7]) {
      for (const shuffle of [true, false]) {
        const q = createQueue(['a', 'b', 'c'], index, shuffle, 'off')
        expect(current(q)).toBe(index === 1.7 ? 'b' : 'a')
        expect([...q.order].sort()).toEqual([0, 1, 2])
      }
    }
  })

  test('empty queue has no current item', () => {
    expect(current(createQueue([], 0, false, 'off'))).toBeNull()
  })

  test('shuffled start keeps the chosen track first', () => {
    const q = createQueue([1, 2, 3, 4], 3, true, 'off', () => 0.1)
    expect(current(q)).toBe(4)
    expect(q.pos).toBe(0)
    expect([...q.order].sort()).toEqual([0, 1, 2, 3])
  })
})

describe('next', () => {
  test('advances to the following track', () => {
    expect(current(next(createQueue(['a', 'b', 'c'], 0, false, 'off'), ok, false)!)).toBe('b')
  })

  test('wraps to the first track with repeat all', () => {
    expect(current(next(createQueue(['a', 'b'], 1, false, 'all'), ok, false)!)).toBe('a')
  })

  test('returns null at the end with repeat off', () => {
    expect(next(createQueue(['a'], 0, false, 'off'), ok, false)).toBeNull()
  })

  test('repeat one keeps the track on auto-advance but not on manual next', () => {
    const q = createQueue(['a', 'b'], 0, false, 'one')
    expect(current(next(q, ok, false)!)).toBe('a')
    expect(current(next(q, ok, true)!)).toBe('b')
  })

  test('skips unplayable tracks', () => {
    const q = createQueue(['a', 'x', 'b'], 0, false, 'off')
    expect(current(next(q, (t) => t !== 'x', true)!)).toBe('b')
  })

  test('returns null when nothing is playable, even with repeat all', () => {
    const q = createQueue(['a', 'x', 'y'], 0, false, 'all')
    expect(next(q, () => false, true)).toBeNull()
  })

  test('repeat one on an unplayable track moves on instead of looping', () => {
    const q = createQueue(['x', 'b'], 0, false, 'one')
    expect(current(next(q, (t) => t !== 'x', false)!)).toBe('b')
  })
})

describe('prev', () => {
  test('goes back one track', () => {
    expect(current(prev(createQueue(['a', 'b', 'c'], 2, false, 'off'), ok)!)).toBe('b')
  })

  test('returns null at the start with repeat off', () => {
    expect(prev(createQueue(['a', 'b'], 0, false, 'off'), ok)).toBeNull()
  })

  test('wraps to the last track with repeat all or repeat one', () => {
    expect(current(prev(createQueue(['a', 'b', 'c'], 0, false, 'all'), ok)!)).toBe('c')
    expect(current(prev(createQueue(['a', 'b', 'c'], 0, false, 'one'), ok)!)).toBe('c')
  })

  test('skips unplayable tracks backwards', () => {
    expect(current(prev(createQueue(['a', 'x', 'b'], 2, false, 'off'), (t) => t !== 'x')!)).toBe('a')
  })
})

describe('setShuffle', () => {
  test('keeps the current track first and produces a permutation', () => {
    const q = setShuffle(createQueue([1, 2, 3, 4, 5], 2, false, 'off'), true, () => 0.42)
    expect(current(q)).toBe(3)
    expect(q.pos).toBe(0)
    expect([...q.order].sort()).toEqual([0, 1, 2, 3, 4])
    expect(q.shuffle).toBe(true)
  })

  test('turning shuffle off restores natural order around the current track', () => {
    const shuffled = setShuffle(createQueue([1, 2, 3, 4, 5], 3, false, 'off'), true, () => 0.7)
    const q = setShuffle(shuffled, false)
    expect(q.order).toEqual([0, 1, 2, 3, 4])
    expect(current(q)).toBe(4)
    expect(q.pos).toBe(3)
  })
})

describe('queue editing', () => {
  test('a drag preview and its inverse agree with the committed move, including duplicates', () => {
    const q = createQueue(['a', 'b', 'a', 'c', 'd'], 2, true, 'all', () => 0.3)
    for (const from of q.order) {
      for (const to of q.order) {
        const moved = move(q, from, to)
        expect(moved.pos).toBe(movedPosition(q.pos, from, to))
        expect(moved.order[moved.pos]).toBe(q.order[q.pos])
        expect(moved.order).toEqual(q.order.map((_, index) => q.order[movedPosition(index, to, from)]))
      }
    }
  })

  test('bad move coordinates never reorder a different song', () => {
    const q = createQueue(['a', 'b', 'c'], 2, false, 'off')
    for (const invalid of [-1, 3, NaN, 1.5, Infinity]) {
      expect(move(q, invalid, 1)).toBe(q)
      expect(move(q, 1, invalid)).toBe(q)
    }
  })

  test('mix refill checks only as far as the fourth playable song and never wraps', () => {
    const q = createQueue(['a', 'x', 'b', 'c', 'd', 'e', 'f'], 0, false, 'all')
    let visited = 0
    const playable = (name: string) => { visited++; return name !== 'x' }
    expect(hasUpcoming(q, playable, 4)).toBe(true)
    expect(visited).toBe(5)
    expect(hasUpcoming({ ...q, pos: 3 }, playable, 4)).toBe(false)
  })

  test('insertNext places items right after the current track', () => {
    const q = insertNext(createQueue(['a', 'b'], 0, false, 'off'), ['z'])
    expect(current(q)).toBe('a')
    expect(upcoming(q)).toEqual(['z', 'b'])
  })

  test('insertNext keeps multiple items in their given order', () => {
    const q = insertNext(createQueue(['a', 'b'], 0, false, 'off'), ['y', 'z'])
    expect(upcoming(q)).toEqual(['y', 'z', 'b'])
  })

  test('append adds items to the end of the queue', () => {
    const q = append(createQueue(['a', 'b'], 0, false, 'off'), ['z'])
    expect(upcoming(q)).toEqual(['b', 'z'])
  })

  test('removing a track before the current one keeps the current track', () => {
    const q = removeAt(createQueue(['a', 'b', 'c'], 2, false, 'off'), 0)
    expect(current(q)).toBe('c')
    expect(q.order).toHaveLength(2)
  })

  test('removing an upcoming track drops it from upcoming', () => {
    const q = removeAt(createQueue(['a', 'b', 'c'], 0, false, 'off'), 1)
    expect(upcoming(q)).toEqual(['c'])
  })

  test('a removed track stays out when shuffle is toggled', () => {
    const q = createQueue(['a', 'b', 'c'], 2, true, 'off', () => 0.1)
    const without = removeAt(q, 1)
    const unshuffled = setShuffle(without, false)
    expect(current(unshuffled)).toBe('c')
    expect(unshuffled.items).toEqual(q.items.filter((_, i) => i !== q.order[1]))
    expect(setShuffle(unshuffled, true).order).toHaveLength(2)
  })

  test('move reorders upcoming tracks without changing the current track', () => {
    const q = move(createQueue(['a', 'b', 'c', 'd'], 0, false, 'off'), 3, 1)
    expect(current(q)).toBe('a')
    expect(upcoming(q)).toEqual(['d', 'b', 'c'])
  })

  test('moving the current track keeps pointing at it', () => {
    const q = move(createQueue(['a', 'b', 'c'], 0, false, 'off'), 0, 2)
    expect(current(q)).toBe('a')
    expect(q.pos).toBe(2)
  })
  test('moveNext brings an upcoming track right after the current one, without a copy', () => {
    const q = moveNext(createQueue(['a', 'b', 'c', 'd'], 1, false, 'off'), 3)
    expect(current(q)).toBe('b')
    expect(upcoming(q)).toEqual(['d', 'c'])
    expect(q.order).toHaveLength(4)
  })

  test('moveNext on a track that already played queues it again right after the current one', () => {
    const q = moveNext(createQueue(['a', 'b', 'c', 'd'], 2, false, 'off'), 0)
    expect(current(q)).toBe('c')
    expect(upcoming(q)).toEqual(['a', 'd'])
    expect(allInOrder(q).filter((r) => r.part === 'played').map((r) => r.item)).toEqual(['b'])
  })

  test('moveNext leaves the queue alone for the current track or a position out of range', () => {
    const q = createQueue(['a', 'b', 'c'], 1, false, 'off')
    expect(moveNext(q, 1)).toBe(q)
    expect(moveNext(q, 7)).toBe(q)
  })
})

describe('allInOrder', () => {
  test('the whole queue in play order, marked as played, current or still to come', () => {
    const q = { ...createQueue(['a', 'b', 'c', 'd'], 0, false, 'off'), pos: 2 }
    expect(allInOrder(q)).toEqual([
      { orderPos: 0, item: 'a', part: 'played' },
      { orderPos: 1, item: 'b', part: 'played' },
      { orderPos: 2, item: 'c', part: 'current' },
      { orderPos: 3, item: 'd', part: 'next' },
    ])
  })

  test('follows the shuffled order, not the list order', () => {
    const q = { items: ['a', 'b', 'c'], order: [2, 0, 1], pos: 0, shuffle: true, repeat: 'off' as const }
    expect(allInOrder(q).map((r) => r.item)).toEqual(['c', 'a', 'b'])
  })
})

describe('upcoming queue management', () => {
  test('clearUpcoming drops only tracks after current and preserves history', () => {
    const q = { ...createQueue(['a', 'b', 'c', 'd'], 0, false, 'off'), pos: 1 }
    const cleared = clearUpcoming(q)
    expect(current(cleared)).toBe('b')
    expect(allInOrder(cleared).map((r) => r.item)).toEqual(['a', 'b'])
    expect(clearUpcoming(cleared)).toBe(cleared)
  })

  test('shuffleUpcoming shuffles only upcoming tracks without touching played or current', () => {
    const q = { ...createQueue(['a', 'b', 'c', 'd', 'e'], 0, false, 'off'), pos: 1 }
    const shuf = shuffleUpcoming(q, () => 0)
    expect(allInOrder(shuf).slice(0, 2).map((r) => r.item)).toEqual(['a', 'b'])
    expect(upcoming(shuf).sort()).toEqual(['c', 'd', 'e'])
    expect(upcoming(shuf)).not.toEqual(['c', 'd', 'e'])
  })

  test('dedupeUpcoming removes upcoming duplicates of current or earlier upcoming items', () => {
    const q = { ...createQueue(['a', 'b', 'c', 'b', 'd', 'c', 'e'], 0, false, 'off'), pos: 1 }
    const { queue: deduped, removed } = dedupeUpcoming(q, (x) => x)
    expect(removed).toBe(2)
    expect(current(deduped)).toBe('b')
    expect(allInOrder(deduped).map((r) => r.item)).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(dedupeUpcoming(deduped, (x) => x)).toEqual({ queue: deduped, removed: 0 })
  })
})
