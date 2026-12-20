import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  followPassage, movePassageEdge, passageLimit, passagePoint, passageTime, passageWindow, validPassage, type PassageClock,
} from './repeatPassage'

describe('practice range', () => {
  it('keeps both handles within the song and leaves time for the normal track transition', () => {
    expect(passageWindow(10.03, 180)).toEqual({ from: 10, to: 22 })
    expect(passageWindow(180, 180)).toEqual({ from: 167.5, to: 179.5 })
    expect(passageWindow(-4, 17.355, 20)).toEqual({ from: 0, to: 16.855 })
    expect(passageWindow(1, 2, 1.5)).toEqual({ from: 0, to: 1.5 })
    expect(passageWindow(1, 1.999)).toBeNull()
    for (const n of [1, 0, NaN, -10, Infinity]) expect(passageWindow(5, 192, n)).toBeNull()
    expect(passageWindow(Infinity, 99)).toBeNull()
    expect(passageWindow(5, Infinity)).toBeNull()
    expect(passageLimit(NaN)).toBe(0)
    expect(passageLimit(31.2349)).toBe(30.734)
  })
  it('drags either end without crossing, reordering or losing the other endpoint', () => {
    const range = { from: 6.123, to: 8.654 }
    expect(movePassageEdge(range, 'from', 12, 10)).toEqual({ from: 7.154, to: 8.654 })
    expect(movePassageEdge(range, 'to', 1, 10)).toEqual({ from: 6.123, to: 7.623 })
    expect(movePassageEdge(range, 'to', 20, 10.037)).toEqual({ ...range, to: 9.537 })
    expect(movePassageEdge(range, 'from', -4, 10)).toEqual({ ...range, from: 0 })
    expect(movePassageEdge(range, 'to', NaN, 10)).toBe(range)
    expect(movePassageEdge(range, 'to', 5, 6)).toBe(range)
  })

  it('keeps dragged boundaries round-trippable for very short and multi-hour tracks', () => {
    for (const duration of [2, 2.035, 180.553, 6555.011]) {
      let range = passageWindow(0, duration)!
      for (const edge of ['to', 'from', 'to', 'from'] as const) {
        for (const ratio of [-1, 0, .023, .723, 1, 2]) {
          range = movePassageEdge(range, edge, ratio * duration, duration)
          expect(validPassage(range, duration)).toBe(true)
          expect(passagePoint(passageTime(range[edge]), duration)).toBeCloseTo(range[edge], 5)
        }
      }
    }
  })

  it('uses the same absolute clock as seeking, without a moving relative origin', () => {
    for (const n of [0, 0.1, 2.003, 5.075, 19.99, 60, 65.533, 9310.152, 3600.6]) {
      expect(passagePoint(passageTime(n), 36000)).toBeCloseTo(n, 5)
    }
    expect(passageTime(59.9996)).toBe('1:00,0')
    expect(passageTime(1.002)).toBe('0:01,002')
    expect(passageTime(1.57)).toBe('0:01,57')
    expect(passageTime(Infinity)).toBe('–:––')
    expect(passagePoint('  1:07.5 ', 70)).toBe(67.5)
    expect(passagePoint('  1:07,5 ', 70)).toBe(67.5)
    for (const text of ['+5', '-10', '−21', '1:60', '', '1,2.4', '91', '1.9999', 'x1']) {
      expect(passagePoint(text, 90)).toBeNull()
    }
  })
  it('rejects reversed, out-of-bounds, nonfinite and too short ranges', () => {
    expect(validPassage({ from: 3.1, to: 4.6 }, 7)).toBe(true)
    expect(validPassage({ from: 0, to: 9.5 }, 10)).toBe(true)
    for (const [from, to] of [[-1, 2], [2, 1], [1, 1], [1, 2.499], [0, 9.501], [NaN, 3], [3, Infinity]]) {
      expect(validPassage({ from, to }, 10)).toBe(false)
    }
  })
  it('keeps preset durations coherent for short, normal and hour-long recordings', () => {
    for (const duration of [2, 3, 5.555, 16, 94.019, 1298.2, 9653]) {
      for (let i = 0; i <= 49; i++) {
        const span = [5, 10, 12, 20, 30][i % 5]
        const range = passageWindow(i * duration / 40, duration, span)!
        expect(validPassage(range, duration)).toBe(true)
        expect(range.to - range.from).toBeCloseTo(Math.min(span, passageLimit(duration)), 3)
      }
    }
  })
})

const loop = { from: 4, to: 7 }
function exercise(delay = 0) {
  let available = true
  let running = true
  let position = 4
  let at = 0
  let serial = 1
  let rate = 1
  const now = () => Date.now()
  const read = vi.fn((): PassageClock | null => available ? {
    time: position + (running ? (now() - at) * rate / 1000 : 0), running, serial,
  } : null)
  const seek = (t: number) => { position = t; at = now(); serial++ }
  const jump = vi.fn((t: number) => {
    if (delay === -1) return
    if (delay === -2) throw Error('unavailable')
    if (!delay) seek(t)
    else { serial++; setTimeout(() => { position = t; at = now() }, delay) }
  })
  const interrupt = vi.fn()
  const stop = followPassage(loop, { read, jump, interrupt, now })
  return {
    stop, jump, read, interrupt, seek,
    terminate() { available = false },
    speed(n: number) { position = read()!.time; rate = n; at = now() },
    buffer(value: boolean) { position = read()!.time; at = now(); running = !value },
  }
}

describe('following a local playback clock', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0) })
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() })
  it('uses exactly one timer and never seeks before B', () => {
    const driver = exercise()
    vi.advanceTimersByTime(2999)
    expect(driver.jump).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(10)
    expect(driver.jump).toHaveBeenLastCalledWith(4)
    vi.advanceTimersByTime(27_100)
    expect(driver.jump).toHaveBeenCalledTimes(10)
    expect(driver.read.mock.calls.length).toBeLessThan(140)
    expect(driver.interrupt).not.toHaveBeenCalled()
    driver.stop()
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(60_000)
    expect(driver.jump).toHaveBeenCalledTimes(10)
  })
  it('waits for delayed output without issuing a second seek', () => {
    const driver = exercise(650)
    vi.advanceTimersByTime(3500)
    expect(driver.jump).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(800)
    expect(driver.jump).toHaveBeenCalledTimes(1)
    expect(driver.interrupt).not.toHaveBeenCalled()
    vi.advanceTimersByTime(2400)
    expect(driver.jump).toHaveBeenCalledTimes(2)
    driver.stop()
  })
  it('does not chase an unresponsive or rejected playback operation', () => {
    for (const delay of [-1, -2]) {
      vi.setSystemTime(0)
      const driver = exercise(delay)
      vi.advanceTimersByTime(10_000)
      expect(driver.jump).toHaveBeenCalledTimes(1)
      expect(driver.interrupt).toHaveBeenCalledWith('missed')
      expect(vi.getTimerCount()).toBe(0)
    }
  })
  it('does not hijack a manual seek outside the passage, even just past B', () => {
    for (const t of [0, 2.9, 7.01, 11]) {
      vi.setSystemTime(0)
      const driver = exercise()
      vi.advanceTimersByTime(600)
      driver.seek(t)
      vi.advanceTimersByTime(4000)
      expect(driver.interrupt).toHaveBeenCalledWith('outside')
      expect(driver.jump).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    }
  })
  it('continues on a manual seek inside the range', () => {
    const driver = exercise()
    vi.advanceTimersByTime(1100)
    driver.seek(4.8)
    vi.advanceTimersByTime(2270)
    expect(driver.jump).toHaveBeenCalledTimes(1)
    expect(driver.interrupt).not.toHaveBeenCalled()
    driver.stop()
  })
  it('tracks playback position, not wall-clock elapsed time', () => {
    const driver = exercise()
    driver.speed(0.5)
    vi.advanceTimersByTime(5900)
    expect(driver.jump).not.toHaveBeenCalled()
    vi.advanceTimersByTime(170)
    expect(driver.jump).toHaveBeenCalledTimes(1)
    driver.stop()
  })
  it('approaches B conservatively when the source runs faster than real time', () => {
    const driver = exercise()
    driver.speed(1.7)
    vi.advanceTimersByTime(1764)
    expect(driver.jump).not.toHaveBeenCalled()
    vi.advanceTimersByTime(22)
    expect(driver.jump).toHaveBeenCalledTimes(1)
    driver.stop()
  })
  it('keeps a short buffer gap quiet and stops after prolonged clock loss', () => {
    const driver = exercise()
    vi.advanceTimersByTime(800)
    driver.buffer(true)
    vi.advanceTimersByTime(6000)
    expect(driver.jump).not.toHaveBeenCalled()
    driver.buffer(false)
    vi.advanceTimersByTime(2300)
    expect(driver.jump).toHaveBeenCalledTimes(1)
    driver.buffer(true)
    vi.advanceTimersByTime(32_000)
    expect(driver.interrupt).toHaveBeenCalledWith('unavailable')
    expect(vi.getTimerCount()).toBe(0)
  })
  it('stops without seeking after a source disappears or changes', () => {
    const driver = exercise()
    vi.advanceTimersByTime(2990)
    driver.terminate()
    vi.advanceTimersByTime(100)
    expect(driver.jump).not.toHaveBeenCalled()
    expect(driver.interrupt).toHaveBeenCalledWith('unavailable')
    expect(vi.getTimerCount()).toBe(0)
  })
  it('handles a detached player or invalid clock before scheduling work', () => {
    for (const clock of [null, { time: NaN, serial: 1, running: true }]) {
      const interrupt = vi.fn()
      const jump = vi.fn()
      followPassage(loop, { read: () => clock, jump, interrupt })
      expect(interrupt).toHaveBeenCalledWith('unavailable')
      expect(jump).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    }
  })
})
