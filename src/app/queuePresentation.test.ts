import { describe, expect, test } from 'vitest'
import {
  canEstimateTail, currentAnchor, GROUP, HEADER, initialQueueViewport, queueEffectFor, queueOffset, queueOrdinals, queueSlot,
  queueViewport, queueWindow, remainingMinutes, ROW, rowTop,
} from './queuePresentation'

describe('queue geometry', () => {
  test('the theater queue fits the current and next rows below its sticky header', () => {
    // At 1220 × 790 the 236 px dock also contains a 46 px tab strip.
    for (const pos of [0, 1, 4, 1500]) {
      const history = { pos, top: 0, height: 190, screen: 790 }
      const initial = initialQueueViewport(pos, 790, history, true)
      expect(initial).toEqual(queueViewport(currentAnchor(pos, true), 790))
      const bottom = rowTop(pos + 1, pos) + ROW
      expect(HEADER + bottom - currentAnchor(pos, true)).toBeLessThanOrEqual(236 - 46)
    }
  })

  test('counts each real heading once and hits the right slot across the active song', () => {
    for (const count of [1, 2, 20, 61, 1500]) {
      for (const pos of new Set([0, Math.floor(count / 2), count - 1])) {
        let top = 0
        for (let i = 0; i < count; i++) {
          if (i === 0 || i === pos || i === pos + 1) top += GROUP
          if (rowTop(i, pos) !== top || queueSlot(top + ROW / 2, pos, count) !== i) {
            throw new Error('Bad slot ' + i + ' with cursor ' + pos)
          }
          top += ROW
        }
        expect(queueOffset(count, pos)).toBe(top)
        expect(queueSlot(-300, pos, count)).toBe(0)
        expect(queueSlot(top + 300, pos, count)).toBe(count - 1)
        expect(currentAnchor(pos)).toBe(pos <= 1 ? 0 : rowTop(pos - 1, pos))
        expect(currentAnchor(pos, true)).toBe(rowTop(pos, pos) - GROUP)
      }
    }
  })

  test('keys duplicate occurrences in item order, including repeated object references', () => {
    const copy = { key: 'a#1' }
    const items = [copy, { key: 'b' }, copy, { key: 'a#1' }, { key: 'b' }]
    const n = queueOrdinals(items)
    expect(Array.from(n)).toEqual([0, 0, 1, 2, 1])
    expect(n.byteLength).toBe(items.length * 4)
    expect(queueOrdinals(items)).toBe(n)
    const keys = [2, 4, 1, 0, 3].map(i => items[i].key + '#' + n[i])
    expect(new Set(keys).size).toBe(items.length)
    expect(keys[0]).toBe('a#1#1')
    expect(Array.from(queueOrdinals(items.slice(1)))).toEqual([0, 0, 1, 1])
    items.push(copy)
    expect(queueOrdinals(items)[5]).toBe(3)
  })

  test('keeps distinct positions beyond 65,535 copies of one item', () => {
    const n = queueOrdinals(Array(66_001).fill({ key: 'repeat' }))
    expect(n[65_535]).toBe(65_535)
    expect(n[65_536]).toBe(65_536)
    expect(n[66_000]).toBe(66_000)
  })

  test('does not silently count unmeasured audio as zero when quoting a total', () => {
    const known = { duration: 110, playable: true }
    const items = [known, { duration: 0, playable: true }, { ...known, isLive: true }, { duration: 0, playable: false }]
    expect(canEstimateTail(items, [0, 3], 0)).toBe(true)
    expect(canEstimateTail(items, [0, 1, 3], 0)).toBe(false)
    expect(canEstimateTail(items, [0, 1, 3], 1)).toBe(true) // The active recording can acquire a measured duration.
    expect(canEstimateTail(items, [1, 0, 3], 1)).toBe(true)
    expect(canEstimateTail(items, [0, 2], 0)).toBe(false)
    expect(canEstimateTail(items, [2, 0], 0)).toBe(false)
    expect(canEstimateTail([known, { ...known, duration: Infinity }], [0, 1], 0)).toBe(false)
    expect(canEstimateTail([], [], 0)).toBe(false)
    expect(remainingMinutes(74, 108, 80)).toBe(2)
    expect(remainingMinutes(3600, 108, 110)).toBe(60)
    expect(remainingMinutes(0, 121, -5)).toBe(3)
    expect(remainingMinutes(0, 0, 0)).toBeNull()
    expect(remainingMinutes(null, 108, 57)).toBeNull()
    expect(remainingMinutes(Infinity, 80, 5)).toBeNull()
    expect(remainingMinutes(0, 40, NaN)).toBeNull()
  })

  test('restores a far-away search in the first virtual window, retaining the exact scroll separately', () => {
    const saved = { pos: 20, top: 87_511.25, height: 610, screen: 744 }
    const first = initialQueueViewport(20, 744, saved)
    expect(first).toEqual(queueViewport(saved.top, 610))
    expect(saved.top).toBe(87_511.25)
    expect(first.top).toBeLessThanOrEqual(saved.top)
    expect(first.top + ROW).toBeGreaterThan(saved.top)
    expect(queueWindow(3200, first.top, first.height).start).toBeGreaterThan(1400)
    expect(initialQueueViewport(20, 986, saved)).toEqual({ ...first, height: 986 })
    expect(initialQueueViewport(20, 744, { ...saved, height: 0 }).height).toBe(744)
    expect(initialQueueViewport(21, 744, saved)).toEqual(initialQueueViewport(21, 744))
    expect(initialQueueViewport(0, 400)).toEqual({ top: 0, height: 400 })
    expect(queueViewport(-9.5, 800).top).toBe(0)
  })

  test('leaves room above and below the visible list at every scroll bucket boundary', () => {
    let bad = 0
    for (const pos of [0, 30, 82, 1031, 2999]) {
      const total = queueOffset(3000, pos)
      for (const height of [210, 519, 854, 1285]) {
        for (let y = 0; y < total - height; y += 137.75) {
          const snap = queueViewport(y, height)
          const { start, end } = queueWindow(3000, snap.top, snap.height)
          const first = queueOffset(start, pos), last = queueOffset(end, pos)
          if (start > 0 && first > y - ROW * 2) bad++
          if (end < 3000 && last < y + height + ROW * 2) bad++
          if (end - start > Math.ceil(height / ROW) + 23) bad++
        }
      }
    }
    expect(bad).toBe(0)
  })

  test('bounds the number of mounted rows and covers the viewport even after distant jumps', () => {
    const count = 100_000
    for (const pos of [0, 27, 1500, count - 1]) {
      for (const top of [0, 184, currentAnchor(pos), queueOffset(count, pos) - 700]) {
        const { start, end } = queueWindow(count, top, 700)
        expect(end - start).toBeLessThan(38)
        expect(queueOffset(start, pos)).toBeLessThanOrEqual(top)
        expect(queueOffset(end, pos)).toBeGreaterThanOrEqual(Math.min(top + 700, queueOffset(count, pos)))
      }
    }
    expect(queueWindow(10, 0, 620)).toEqual({ start: 0, end: 10 })
  })
})

test('automatic styles are stable for a song, varied across songs, and yield to reduced motion', () => {
  expect(new Set(['1', '2', '3', '4'].map(id => queueEffectFor('auto', id, false))).size).toBe(4)
  expect(queueEffectFor('auto', 'a', false)).toBe(queueEffectFor('auto', 'a', false))
  expect(queueEffectFor('auto', 'a', true)).toBe('off')
  expect(queueEffectFor('stars', 'b', true)).toBe('off')
  expect(queueEffectFor('vinyl', 'a', false)).toBe('vinyl')
  expect(queueEffectFor('off', 'a', false)).toBe('off')
})
