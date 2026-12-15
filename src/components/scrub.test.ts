import { describe, expect, it } from 'vitest'
import { beginScrub, continueScrub, seekKey, unit } from './scrub'

describe('waveform scrubbing', () => {
  it('uses the actual horizontal coordinate, even after leaving and returning to the rail', () => {
    let drag = beginScrub(.35, false)
    drag = continueScrub(drag, 1.4, false)
    expect(drag.value).toBe(1)
    drag = continueScrub(drag, 1.2, false)
    expect(drag.value).toBe(1)
    drag = continueScrub(drag, .82, false)
    expect(drag.value).toBeCloseTo(.82)
    expect(continueScrub(drag, -.2, false).value).toBe(0)
  })

  it('switches to 5× precision and back without teleporting the preview', () => {
    const start = beginScrub(.3, false)
    const fine = continueScrub(start, .8, true)
    expect(fine.value).toBeCloseTo(.4)
    const hold = continueScrub(fine, .8, false)
    expect(hold.value).toBeCloseTo(.4)
    expect(continueScrub(hold, .7, false).value).toBeCloseTo(.3)
    const touch = continueScrub(beginScrub(.5, true), .2, true)
    expect(touch.value).toBeCloseTo(.44)
  })

  it('bounds invalid or missing positions instead of exposing NaN to the canvas or slider', () => {
    expect([NaN, Infinity, -Infinity, -1, 0, .48, 1, 2].map(unit)).toEqual([0, 0, 0, 0, 0, .48, 1, 1])
  })

  it('supports 5, 1 and 30 second keys independently of track length', () => {
    for (const duration of [45, 193, 3912, 10200]) {
      const now = 12 / duration, step = 5 / duration
      expect(seekKey(now, step, 'ArrowRight', false)).toBeCloseTo(17 / duration)
      expect(seekKey(now, step, 'ArrowLeft', true)).toBeCloseTo(11 / duration)
      expect(seekKey(now, step, 'ArrowUp', true)).toBeCloseTo(13 / duration)
      expect(seekKey(now, step, 'ArrowDown', false)).toBeCloseTo(7 / duration)
      expect(seekKey(now, step, 'PageUp', false)).toBeCloseTo(42 / duration)
      expect(seekKey(now, step, 'PageDown', false)).toBe(0)
      expect(seekKey(now, step, 'Home', false)).toBe(0)
      expect(seekKey(now, step, 'End', false)).toBe(1)
      expect(seekKey(now, step, 'Enter', false)).toBeNull()
      expect(seekKey(now, step, 'toString', false)).toBeNull()
    }
  })
})
