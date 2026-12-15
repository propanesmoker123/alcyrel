export function unit(value: number) {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
}

export function beginScrub(x: number, fine: boolean) {
  const value = unit(x)
  return { x: value, originX: value, originValue: value, value, fine }
}

export type Scrub = ReturnType<typeof beginScrub>

/** Shift or a vertical pull on touch changes sensitivity, not position.
 * Keep raw X for an out-of-bounds pointer until it returns to the rail. */
export function continueScrub(prev: Scrub, x: number, fine: boolean): Scrub {
  if (!Number.isFinite(x)) return prev
  const originX = fine === prev.fine ? prev.originX : prev.x
  const originValue = fine === prev.fine ? prev.originValue : prev.value
  return { x, originX, originValue, value: unit(originValue + (x - originX) * (fine ? .2 : 1)), fine }
}

export function seekKey(value: number, step: number, key: string, fine: boolean) {
  const stride = fine ? step / 5 : step
  switch (key) {
    case 'ArrowRight':
    case 'ArrowUp': return unit(value + stride)
    case 'ArrowLeft':
    case 'ArrowDown': return unit(value - stride)
    case 'PageUp': return unit(value + step * 6)
    case 'PageDown': return unit(value - step * 6)
    case 'Home': return 0
    case 'End': return 1
    default: return null
  }
}
