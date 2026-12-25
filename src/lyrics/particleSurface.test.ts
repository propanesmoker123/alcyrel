import { describe, expect, test } from 'vitest'
import { AMBIENT_FRAME_MS } from './atmospheres'
import { createParticleSurfaceLoop, type SurfaceCanvas, type SurfaceContext } from './particleSurface'

function createHarness(options: {
  clientWidth?: number
  clientHeight?: number
  dpr?: number
  isSparks?: boolean
  mistSurface?: boolean
  frameInterval?: number
  hasActiveSparks?: () => boolean
} = {}) {
  let now = 100
  let dpr = options.dpr ?? 1
  let nextRafId = 1
  let blank = true
  let backingResizes = 0
  const queued = new Map<number, (ts: number) => void>()
  const paints: Array<{ now: number; dtMs: number; width: number; height: number; canvasW: number; canvasH: number }> = []
  const transforms: Array<[number, number, number, number, number, number]> = []

  let _w = 300
  let _h = 150
  const canvas: SurfaceCanvas = {
    clientWidth: options.clientWidth ?? 1240,
    clientHeight: options.clientHeight ?? 800,
    get width() {
      return _w
    },
    set width(value: number) {
      _w = value
      blank = true
      backingResizes++
    },
    get height() {
      return _h
    },
    set height(value: number) {
      _h = value
      blank = true
      backingResizes++
    },
  }

  const ctx: SurfaceContext = {
    setTransform(a, b, c, d, e, f) {
      transforms.push([a, b, c, d, e, f])
    },
  }

  const loop = createParticleSurfaceLoop({
    canvas,
    ctx,
    isSparks: options.isSparks ?? false,
    mistSurface: options.mistSurface ?? false,
    frameInterval: options.frameInterval ?? AMBIENT_FRAME_MS,
    getDpr: () => dpr,
    getNow: () => now,
    requestFrame: (cb) => {
      const id = nextRafId++
      queued.set(id, cb)
      return id
    },
    cancelFrame: (id) => {
      queued.delete(id)
    },
    shouldPaintOnResize: options.isSparks ? () => Boolean(options.hasActiveSparks?.()) : undefined,
    paint: (ts, dtMs, width, height) => {
      blank = false
      paints.push({ now: ts, dtMs, width, height, canvasW: canvas.width, canvasH: canvas.height })
      return options.isSparks ? Boolean(options.hasActiveSparks?.()) : true
    },
  })

  const tickRaf = (ts: number) => {
    now = ts
    const callbacks = Array.from(queued.entries())
    queued.clear()
    for (const [, cb] of callbacks) cb(ts)
  }

  return {
    canvas,
    loop,
    paints,
    transforms,
    tickRaf,
    setNow: (ts: number) => { now = ts },
    setDpr: (next: number) => { dpr = next },
    isBlank: () => blank,
    backingResizes: () => backingResizes,
    queuedCount: () => queued.size,
  }
}

describe('particleSurface resize loop', () => {
  test('repaints synchronously when ResizeObserver clears the canvas during an active throttled rAF loop', () => {
    const h = createHarness({ clientWidth: 1240, clientHeight: 800 })
    h.loop.resize()
    // After initial mount resize, the canvas must already be painted (not blank).
    expect(h.isBlank()).toBe(false)
    expect(h.paints).toHaveLength(1)
    expect(h.queuedCount()).toBe(1)

    // Next compositor frame at 120Hz (+8ms): rAF is throttled (8ms < 33.3ms), then ResizeObserver fires.
    h.tickRaf(108)
    expect(h.paints).toHaveLength(1)
    h.canvas.clientWidth = 1280
    h.canvas.clientHeight = 820
    h.setNow(108.5)
    h.loop.resize()

    // Critical anti-flicker invariant: mutating canvas.width/height cleared the backing store,
    // so resize() MUST repaint immediately in the same turn before browser compositing.
    expect(h.isBlank()).toBe(false)
    expect(h.paints).toHaveLength(2)
    expect(h.paints[1]).toMatchObject({ width: 1280, height: 820, dtMs: 8.5 })
    // And the transform was applied to the new backing store before painting.
    expect(h.transforms.at(-1)).toEqual([
      h.canvas.width / 1280,
      0,
      0,
      h.canvas.height / 820,
      0,
      0,
    ])

    // Subsequent rAF 8ms later must stay throttled (no redundant double-paint right after resize).
    h.tickRaf(116)
    expect(h.paints).toHaveLength(2)
    expect(h.isBlank()).toBe(false)

    // Once frameInterval elapses after the resize paint, normal 30fps loop resumes.
    h.tickRaf(143)
    expect(h.paints).toHaveLength(3)

    // Same-frame ResizeObserver firing immediately after frame() painted (dt = 0)
    // must still repaint synchronously so the cleared canvas never flashes blank.
    h.canvas.clientWidth = 1320
    h.setNow(143)
    h.loop.resize()
    expect(h.isBlank()).toBe(false)
    expect(h.paints).toHaveLength(4)
    expect(h.paints[3]).toMatchObject({ width: 1320, height: 820, dtMs: 0 })
  })

  test('does not reallocate or double-paint when ResizeObserver fires with identical pixel dimensions', () => {
    const h = createHarness({ clientWidth: 1240, clientHeight: 800 })
    h.loop.resize()
    const initialResizes = h.backingResizes()
    expect(h.paints).toHaveLength(1)

    // ResizeObserver fires once immediately after mount with unchanged size.
    h.setNow(102)
    h.loop.resize()
    expect(h.backingResizes()).toBe(initialResizes)
    expect(h.paints).toHaveLength(1)
    expect(h.isBlank()).toBe(false)
  })

  test('does not double-paint when DPI changes inside an active rAF frame, but repaints on external DPI change', () => {
    const h = createHarness({ clientWidth: 1000, clientHeight: 600, dpr: 1 })
    h.loop.resize()
    expect(h.paints).toHaveLength(1)

    // External monitor DPI switch (matchMedia/focus): clears backing store and repaints immediately.
    h.setDpr(1.5)
    h.setNow(112)
    h.loop.refreshDensity(true)
    expect(h.isBlank()).toBe(false)
    expect(h.paints).toHaveLength(2)

    // DPI change discovered inside frame(): resizes once and paints once (no double paint).
    h.setDpr(2)
    h.tickRaf(150)
    expect(h.isBlank()).toBe(false)
    expect(h.paints).toHaveLength(3)
  })

  test('sparks mode stays asleep on idle resize but repaints immediately if sparks are active', () => {
    let active = false
    const h = createHarness({
      clientWidth: 400,
      clientHeight: 600,
      isSparks: true,
      frameInterval: 1000 / 60,
      hasActiveSparks: () => active,
    })
    h.loop.resize()
    expect(h.paints).toHaveLength(0)
    expect(h.queuedCount()).toBe(0)

    // Activate a spark burst, paint it, then resize mid-burst.
    active = true
    h.loop.scheduleFrame()
    h.tickRaf(110)
    expect(h.paints).toHaveLength(1)
    expect(h.isBlank()).toBe(false)

    h.canvas.clientWidth = 440
    h.setNow(115)
    h.loop.resize()
    expect(h.isBlank()).toBe(false)
    expect(h.paints).toHaveLength(2)
  })

  test('stops cleanly on dispose and releases backing store', () => {
    const h = createHarness({ clientWidth: 1200, clientHeight: 700 })
    h.loop.resize()
    expect(h.queuedCount()).toBe(1)

    h.loop.dispose()
    expect(h.queuedCount()).toBe(0)
    expect(h.canvas.width).toBe(0)
    expect(h.canvas.height).toBe(0)

    h.canvas.clientWidth = 1300
    h.loop.resize()
    expect(h.paints).toHaveLength(1)
  })
})
