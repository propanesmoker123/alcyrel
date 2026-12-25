import { canvasScale } from './atmospheres'

export interface SurfaceCanvas {
  clientWidth: number
  clientHeight: number
  width: number
  height: number
}

export interface SurfaceContext {
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void
}

export interface ParticleSurfaceLoopOptions {
  canvas: SurfaceCanvas
  ctx: SurfaceContext
  isSparks: boolean
  mistSurface: boolean
  frameInterval: number
  getDpr: () => number
  getNow: () => number
  requestFrame: (cb: (now: number) => void) => number
  cancelFrame: (id: number) => void
  onObserve?: (now: number, physicalPixels: number) => void
  onDensityChange?: (nextDpr: number) => void
  shouldPaintOnResize?: () => boolean
  paint: (now: number, dtMs: number, width: number, height: number) => boolean
}

export interface ParticleSurfaceLoop {
  resize(): void
  refreshDensity(repaint?: boolean): void
  scheduleFrame(): void
  dispose(): void
}

export function createParticleSurfaceLoop(options: ParticleSurfaceLoopOptions): ParticleSurfaceLoop {
  const {
    canvas,
    ctx,
    isSparks,
    mistSurface,
    frameInterval,
    getDpr,
    getNow,
    requestFrame,
    cancelFrame,
    onObserve,
    onDensityChange,
    shouldPaintOnResize = () => !isSparks,
    paint,
  } = options

  let width = Math.max(1, canvas.clientWidth)
  let height = Math.max(1, canvas.clientHeight)
  let density = getDpr() || 1
  let raf = 0
  let last = getNow()
  let nextDrawAt = 0
  let hasPainted = false
  let disposed = false

  const scheduleFrame = () => {
    if (disposed || raf) return
    last = getNow()
    nextDrawAt = last
    raf = requestFrame(frame)
  }

  const syncSurface = (): boolean => {
    width = Math.max(1, canvas.clientWidth)
    height = Math.max(1, canvas.clientHeight)
    const scale = canvasScale(width, height, density, isSparks, mistSurface)
    // ResizeObserver also fires once on mount. Never reallocate an identical backing store.
    const w = Math.max(1, Math.round(width * scale))
    const h = Math.max(1, Math.round(height * scale))
    const cleared = canvas.width !== w || canvas.height !== h
    if (canvas.width !== w) canvas.width = w
    if (canvas.height !== h) canvas.height = h
    ctx.setTransform(w / width, 0, 0, h / height, 0, 0)
    return cleared
  }

  const resize = () => {
    if (disposed) return
    const cleared = syncSurface()
    if (!shouldPaintOnResize()) return
    if (cleared || !hasPainted) {
      // Mutating canvas.width/height synchronously clears its backing store right before browser paint.
      // Repaint immediately so ResizeObserver never leaves a blank frame on screen.
      const now = getNow()
      const dtMs = hasPainted ? Math.max(0, Math.min(64, now - last)) : 0
      last = now
      nextDrawAt = now + frameInterval
      hasPainted = true
      const keepRunning = paint(now, dtMs, width, height)
      if (!disposed && keepRunning && !raf) raf = requestFrame(frame)
      return
    }
    scheduleFrame()
  }

  const refreshDensity = (repaint = true) => {
    const nextDpr = getDpr() || 1
    if (disposed || density === nextDpr) return
    density = nextDpr
    onDensityChange?.(nextDpr)
    if (repaint) resize()
    else syncSurface()
  }

  const frame = (now: number) => {
    raf = 0
    if (disposed) return
    onObserve?.(now, width * height * density * density)
    if (now < nextDrawAt - 1) {
      raf = requestFrame(frame)
      return
    }
    nextDrawAt = Math.max(now + frameInterval * 0.5, nextDrawAt + frameInterval)
    if (density !== (getDpr() || 1)) refreshDensity(false)
    const dtMs = Math.max(1, Math.min(64, now - last))
    last = now
    hasPainted = true
    const keepRunning = paint(now, dtMs, width, height)
    if (!disposed && keepRunning && !raf) raf = requestFrame(frame)
  }

  const dispose = () => {
    disposed = true
    if (raf) {
      cancelFrame(raf)
      raf = 0
    }
    canvas.width = canvas.height = 0
  }

  return { resize, refreshDensity, scheduleFrame, dispose }
}
