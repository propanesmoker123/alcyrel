/**
 * Sample the existing particle rAF, not the 30 Hz paint clock. A short seek,
 * a tab opening or an inactive window must not change the visual treatment.
 * Only step down after two consecutive pressured windows. Latch it for the
 * current player view so an improvement cannot turn into visible oscillation.
 */
export function createSceneBudget() {
  let last: number | undefined
  let pixels = 0
  let limitedAt = 0
  let elapsed = 0
  let frames = 0
  let late = 0
  let strikes = 0

  const clearSample = () => {
    elapsed = frames = late = 0
  }

  const reset = () => {
    last = undefined
    pixels = limitedAt = strikes = 0
    clearSample()
  }

  /** Only report a change. The caller must not set state on every frame. */
  function sample(now: number, area: number): boolean | null {
    if (!Number.isFinite(now) || !Number.isFinite(area) || area <= 0) return null
    if (limitedAt) {
      // Reconsider when docking or moving to a materially smaller display.
      if (area >= limitedAt * .72) return null
      reset()
      return false
    }

    const dt = last == null ? 0 : now - last
    last = now
    if (dt <= 0 || dt > 120 || !pixels || Math.abs(area - pixels) > pixels * .16) {
      pixels = area
      strikes = 0
      clearSample()
      return null
    }

    frames++
    elapsed += dt
    if (dt > 21) late++
    if (elapsed < 650) return null

    const stressed = frames * 1000 < 53 * elapsed && late >= 4 && late > frames * .14
    strikes = stressed ? strikes + 1 : 0
    clearSample()
    if (strikes < 2) return null
    limitedAt = area
    return true
  }

  return { sample, reset }
}
