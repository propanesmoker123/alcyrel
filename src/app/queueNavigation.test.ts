import { describe, expect, test, vi } from 'vitest'
import { firstAtOrAfter, foldForFind, runFind, type FindPlan } from '../lib/panelFind'
import { createQueue, move, removeAt } from '../player/queue'
import { keyboardTarget, queueFindPlan, visibleRowTop } from './queueNavigation'
import { HEADER, ROW, rowTop } from './queuePresentation'

const tracks = [
  { title: 'На краю мая', artist: 'Тихий снег', subtitle: 'Квартет' },
  { title: 'Жёлтый сад', artist: 'Дом на воде' },
  { title: 'Été dans la ville', artist: 'La Rue' },
  { title: 'Туман над рекой', artist: 'Атлас' },
]
const q = createQueue([...tracks, tracks[1], tracks[3]], 2, false, 'off')
const all = (plan: FindPlan | null) => {
  const values: number[] = []
  if (plan) runFind(plan, hits => values.push(...hits))
  return values
}

describe('local queue finder', () => {
  test('matches a title, artist and version together without losing Cyrillic letters', () => {
    expect(all(queueFindPlan(q, ' НА  воДЕ жЕлТЫЙ '))).toEqual([1, 4])
    expect(all(queueFindPlan(q, 'квартет  снег'))).toEqual([0])
    expect(all(queueFindPlan(q, 'été   la-rue'))).toEqual([2])
    expect(all(queueFindPlan(q, 'ete'))).toEqual([2])
    expect(all(queueFindPlan(q, 'снег • КВАРТЕТ'))).toEqual([0])
    expect(foldForFind('йод')).not.toBe(foldForFind('иод'))
    expect(foldForFind(' А  —  Б ')).toBe('а б')
    expect(queueFindPlan(q, '   ')).toBe(null)
    expect(all(queueFindPlan(q, '.*(?=)'))).toEqual([])
  })

  test('a missing artist on an older local item is not searchable as literal undefined', () => {
    const saved = { items: [{ title: 'Вечер', artist: undefined as unknown as string }], order: [0] }
    expect(all(queueFindPlan(saved, 'undefined'))).toEqual([])
    expect(all(queueFindPlan(saved, 'вечер'))).toEqual([0])
  })

  test('a number jumps to an occurrence, not a catalog id or a position before shuffle', () => {
    const changed = move(q, 4, 0)
    expect(all(queueFindPlan(changed, '# 1'))).toEqual([0])
    expect(all(queueFindPlan(changed, '№6'))).toEqual([5])
    expect(all(queueFindPlan(changed, '#0'))).toEqual([])
    expect(all(queueFindPlan(changed, '#999999999999999999999'))).toEqual([])
    expect(all(queueFindPlan(changed, 'Желтый'))).toEqual([0, 2])
    expect(all(queueFindPlan(removeAt(changed, 0), 'Желтый'))).toEqual([1])
    expect(q.order).toEqual([0, 1, 2, 3, 4, 5])
  })

  test('chooses the first matching queue slot at or beyond the cursor and wraps', () => {
    expect(firstAtOrAfter([], 0)).toBe(-1)
    expect(firstAtOrAfter([0, 3, 5], 3)).toBe(1)
    expect(firstAtOrAfter([0, 3, 5], 4)).toBe(2)
    expect(firstAtOrAfter([0, 3, 5], 900)).toBe(0)
    expect(firstAtOrAfter([8], 0)).toBe(0)
  })

  test('cancels a long search without publishing partial or stale hits', () => {
    vi.useFakeTimers()
    try {
      const completed = vi.fn()
      const tested = vi.fn((index: number) => index % 20 === 0)
      let tick = 0
      const stop = runFind({ start: 0, end: 100_000, accepts: tested }, completed, () => ++tick * 8)
      const processed = tested.mock.calls.length
      expect(processed).toBeGreaterThan(0)
      expect(processed).toBeLessThan(400)
      stop()
      vi.runAllTimers()
      expect(tested).toHaveBeenCalledTimes(processed)
      expect(completed).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })

  test('a completed scan is ordered even when split across turns', () => {
    vi.useFakeTimers()
    try {
      const completed = vi.fn()
      let tick = 0
      const stop = runFind({ start: 0, end: 5011, accepts: i => !(i % 997) }, completed, () => ++tick * 8)
      vi.runAllTimers()
      expect(completed).toHaveBeenCalledTimes(1)
      expect(completed).toHaveBeenCalledWith([0, 997, 1994, 2991, 3988, 4985])
      stop()
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })
})

describe('keyboard and virtualized rows', () => {
  test('moves by row or currently visible page, without wrapping at the ends', () => {
    const height = HEADER + ROW * 7
    expect(keyboardTarget('ArrowUp', 0, 1200, height)).toBe(0)
    expect(keyboardTarget('ArrowDown', 15, 1200, height)).toBe(16)
    expect(keyboardTarget('End', 15, 1200, height)).toBe(1199)
    expect(keyboardTarget('Home', 15, 1200, height)).toBe(0)
    expect(keyboardTarget('PageUp', 15, 1200, height)).toBe(9)
    expect(keyboardTarget('PageDown', 15, 1200, height)).toBe(21)
    expect(keyboardTarget('PageDown', 1198, 1200, height)).toBe(1199)
    expect(keyboardTarget('PageDown', 0, 2, 12)).toBe(1)
    expect(keyboardTarget('ArrowDown', 0, 0, height)).toBe(null)
    expect(keyboardTarget('ArrowLeft', 3, 6, height)).toBe(null)
  })

  test('never hides the destination behind the sticky header, even around group boundaries', () => {
    for (const pos of [0, 1, 10, 999]) {
      for (const index of [0, 1, 9, 10, 11, 999, 3002]) {
        for (const h of [HEADER + ROW + 4, 310, 610]) {
          for (const top of [0, 72, rowTop(pos, pos), 78000]) {
            const next = visibleRowTop(index, pos, top, h)
            const actual = rowTop(index, pos) - next
            expect(next).toBeGreaterThanOrEqual(0)
            expect(actual).toBeGreaterThanOrEqual(0)
            expect(actual + ROW).toBeLessThanOrEqual(h - HEADER)
          }
        }
      }
    }
  })
})
