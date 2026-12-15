import { describe, expect, it } from 'vitest'
import {
  confineLens, coverFrame, maxZoom, nextStep, normalLens, panLens, pinchLens, resizeLens, wheelScale, zoomAt,
} from './coverLens'

const view = { width: 800, height: 600 }
const large = { width: 1600, height: 1200 }
const frame = coverFrame(view, large)!
const square = coverFrame(view, { width: 800, height: 800 })!
const portrait = coverFrame(view, { width: 500, height: 1000 })!

describe('cover frame', () => {
  it('fits a natural aspect without stretching portrait or panoramic artwork', () => {
    expect(frame.fit).toEqual(view)
    expect(square.fit).toEqual({ width: 600, height: 600 })
    expect(portrait.fit).toEqual({ width: 300, height: 600 })
    expect(coverFrame(view, { width: 2000, height: 500 })?.fit).toEqual({ width: 800, height: 200 })
    expect(coverFrame({ width: 0, height: 10 }, large)).toBeNull()
    expect(coverFrame(view, { width: NaN, height: 50 })).toBeNull()
  })
  it('keeps content centered until the corresponding dimension overflows', () => {
    expect(panLens(normalLens, 80, 90, frame)).toEqual(normalLens)
    expect(confineLens({ x: 200, y: 450, scale: 2 }, portrait)).toEqual({ x: 0, y: 300, scale: 2 })
    expect(confineLens({ x: -300, y: -405, scale: 2 }, square)).toEqual({ x: -200, y: -300, scale: 2 })
    expect(confineLens({ x: Infinity, y: -100, scale: 8 }, square)).toEqual({ x: 0, y: -100, scale: maxZoom })
    expect(confineLens({ x: 500, y: 900, scale: 0.1 }, square)).toBe(normalLens)
  })
  it('keeps the artwork point under the pointer when zooming, then resets at fit', () => {
    const p = { x: 125, y: -73 }
    const a = zoomAt(normalLens, 2, frame, p)
    expect(a).toEqual({ x: -125, y: 73, scale: 2 })
    const b = zoomAt(a, 3.75, frame, p)
    expect((p.x - b.x) / b.scale).toBeCloseTo(p.x, 6)
    expect((p.y - b.y) / b.scale).toBeCloseTo(p.y, 6)
    expect(zoomAt(b, 1, frame, p)).toBe(normalLens)
  })
  it('retains the relative image point at the centre across a resize', () => {
    const current = { x: -110, y: 230, scale: 2 }
    const smaller = coverFrame({ width: 400, height: 300 }, large)!
    const next = resizeLens(current, frame, smaller)
    expect(next).toEqual({ x: -55, y: 115, scale: 2 })
    expect(resizeLens(next, smaller, frame)).toEqual(current)
  })
  it('follows a two-finger midpoint and avoids unstable gestures with nearly coincident fingers', () => {
    const left = { x: -100, y: 30 }
    const right = { x: 100, y: 30 }
    const pinched = pinchLens(normalLens, [left, right], [{ x: -180, y: 20 }, { x: 220, y: 20 }], frame)
    expect(pinched).toEqual({ scale: 2, x: 20, y: -40 })
    expect(pinchLens(normalLens, [left, left], [left, right], frame)).toBe(normalLens)
    expect(pinchLens(pinched, [left, right], [left, left], frame)).toBe(pinched)
  })
  it('avoids blank space or off-canvas drift across arbitrary wheel positions and pans', () => {
    let bad = 0
    for (const f of [frame, square, portrait]) {
      let lens = normalLens
      for (let i = 1; i < 1700; i++) {
        const point = { x: 440 * Math.sin(i / 7), y: 370 * Math.cos(i / 31) }
        const target = wheelScale(lens.scale, 140 * Math.cos(i), i % 3)
        lens = zoomAt(lens, target, f, point)
        lens = panLens(lens, point.y * i / 220, point.x, f)
        const x = Math.abs(lens.x) - Math.max(0, (f.fit.width * lens.scale - f.view.width) / 2)
        const y = Math.abs(lens.y) - Math.max(0, (f.fit.height * lens.scale - f.view.height) / 2)
        if (!Number.isFinite(x + y + lens.scale) || x > 0.001 || y > 0.001 || lens.scale < 1 || lens.scale > maxZoom) bad++
      }
    }
    expect(bad).toBe(0)
  })
  it('steps predictably from wheel or pinch values without crossing the allowed bounds', () => {
    expect(nextStep(1, -1)).toBe(1)
    expect(nextStep(1.48, 1)).toBe(1.5)
    expect(nextStep(1.5, 1)).toBe(2)
    expect(nextStep(1.9, -1)).toBe(1.5)
    expect(nextStep(4, 1)).toBe(4)
    expect(wheelScale(1, 150, 0)).toBe(1)
    expect(wheelScale(4, -10, 0)).toBe(4)
    expect(wheelScale(2, 1, 1)).toBe(wheelScale(2, 18, 0))
    expect(wheelScale(2, NaN, 0)).toBe(2)
  })
})
