export interface Point { x: number; y: number }
export interface Size { width: number; height: number }
export interface Lens extends Point { scale: number }
export interface LensFrame { view: Size; fit: Size }

export const normalLens: Lens = { x: 0, y: 0, scale: 1 }
export const zoomSteps = [1, 1.25, 1.5, 2, 2.5, 3, 4]
export const maxZoom = zoomSteps[zoomSteps.length - 1]
const usable = (v: number) => Number.isFinite(v) && v > 0
const constrain = (v: number, limit: number) => Number.isFinite(v) ? Math.min(limit, Math.max(-limit, v)) : 0
const ratio = (value: number) => Number.isFinite(value) ? Math.max(1, Math.min(maxZoom, value)) : 1

export function coverFrame(view: Size, image: Size): LensFrame | null {
  if (![view.width, view.height, image.width, image.height].every(usable)) return null
  const factor = Math.min(view.width / image.width, view.height / image.height)
  return { view, fit: { width: image.width * factor, height: image.height * factor } }
}

/** All coordinates are relative to the viewport centre. An axis that fits
 * stays centred, including portrait artwork inside a landscape window. */
export function confineLens(lens: Lens, frame: LensFrame): Lens {
  const scale = ratio(lens.scale)
  if (scale === 1) return normalLens
  const x = Math.max(0, (frame.fit.width * scale - frame.view.width) / 2)
  const y = Math.max(0, (frame.fit.height * scale - frame.view.height) / 2)
  return { scale, x: constrain(lens.x, x), y: constrain(lens.y, y) }
}

export function zoomAt(lens: Lens, scale: number, frame: LensFrame, anchor: Point = normalLens, target = anchor): Lens {
  const next = ratio(scale)
  const change = next / ratio(lens.scale)
  return confineLens({
    scale: next,
    x: target.x - (anchor.x - lens.x) * change,
    y: target.y - (anchor.y - lens.y) * change,
  }, frame)
}

export function panLens(lens: Lens, dx: number, dy: number, frame: LensFrame) {
  return confineLens({ ...lens, x: lens.x + dx, y: lens.y + dy }, frame)
}

const middle = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
const span = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)

export function pinchLens(lens: Lens, start: [Point, Point], end: [Point, Point], frame: LensFrame) {
  const before = span(...start)
  const after = span(...end)
  if (before < 5 || after < 5) return lens
  return zoomAt(lens, lens.scale * after / before, frame, middle(...start), middle(...end))
}

export function resizeLens(lens: Lens, previous: LensFrame, frame: LensFrame) {
  return confineLens({
    scale: lens.scale,
    x: lens.x * frame.fit.width / previous.fit.width,
    y: lens.y * frame.fit.height / previous.fit.height,
  }, frame)
}

export function nextStep(scale: number, direction: number): number {
  if (direction > 0) return zoomSteps.find(step => step > scale + 1e-5) ?? maxZoom
  for (let i = zoomSteps.length - 1; i >= 0; i--) {
    if (zoomSteps[i] < scale - 1e-5) return zoomSteps[i]
  }
  return 1
}

export function wheelScale(scale: number, dy: number, unit: number) {
  if (!Number.isFinite(dy)) return scale
  const pixels = dy * (unit === 1 ? 18 : unit === 2 ? 300 : 1)
  return ratio(scale * Math.exp(-constrain(pixels, 180) * 0.0025))
}
