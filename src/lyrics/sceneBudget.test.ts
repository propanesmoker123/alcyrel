import { describe, expect, it } from 'vitest'
import { createSceneBudget } from './sceneBudget'

const hd = 1920 * 1080

function sequence() {
  const guard = createSceneBudget()
  let now = 0
  const visit = (count: number, interval: number | number[], pixels = hd) => {
    const signals = []
    for (let i = 0; i < count; i++) {
      now += Array.isArray(interval) ? interval[i % interval.length] : interval
      const result = guard.sample(now, pixels)
      if (result !== null) signals.push(result)
    }
    return signals
  }
  guard.sample(0, hd)
  return { guard, visit }
}

describe('focus the motion budget on the requested particle scene', () => {
  it('does not interfere at full speed or on high-refresh screens', () => {
    for (const hz of [60, 75, 90, 120, 144, 165]) {
      expect(sequence().visit(hz * 16, 1000 / hz)).toEqual([])
    }
  })

  it('rejects a cold frame, a single busy interval and a pause between measurements', () => {
    const { visit } = sequence()
    expect(visit(1, 84)).toEqual([])
    expect(visit(100, 1000 / 60)).toEqual([])
    expect(visit(21, 1000 / 30)).toEqual([])
    expect(visit(1, 900)).toEqual([])
    expect(visit(21, 1000 / 30)).toEqual([])
    expect(visit(220, 1000 / 60)).toEqual([])
  })

  it('emits one decision rather than toggling as soon as the UI catches up', () => {
    const { visit } = sequence()
    expect(visit(20, 1000 / 30)).toEqual([])
    expect(visit(20, 1000 / 30)).toEqual([true])
    expect(visit(500, 1000 / 60)).toEqual([])
    expect(visit(70, 32, hd * .8)).toEqual([])
    expect(visit(80, 16, 960 * 620)).toEqual([false])
    expect(visit(150, [16.7, 33.3, 16.7], 960 * 620)).toEqual([true])
  })

  it('does not latch during a resize, then recalibrates on a stable surface', () => {
    const { visit } = sequence()
    for (let i = 0; i < 10; i++) expect(visit(18, 33, i % 2 ? hd : hd / 2)).toEqual([])
    expect(visit(50, 33)).toEqual([true])
  })

  it('ignores malformed inputs, accepts fresh playback after reset and tolerates isolated dropped frames', () => {
    const { guard, visit } = sequence()
    expect(guard.sample(NaN, hd)).toBeNull()
    expect(guard.sample(1, 0)).toBeNull()
    expect(guard.sample(1, Infinity)).toBeNull()
    expect(visit(420, [33, 17, 16, 17, 17, 16, 17, 17, 16, 17])).toEqual([])
    expect(visit(80, 33)).toEqual([true])
    guard.reset()
    expect(visit(90, 33)).toEqual([true])
  })
})
