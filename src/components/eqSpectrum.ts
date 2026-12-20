/** Logarithmic band ranges and envelope state live for the lifetime of a sample rate. */
export function createSpectrum(edges: readonly number[], sampleRate: number, binCount: number) {
  const count = edges.length - 1
  const bins = new Uint8Array(binCount)
  const bars = new Float32Array(count)
  const peaks = new Float32Array(count)
  const speed = new Float32Array(count)
  const binHz = sampleRate / (2 * binCount)
  const ranges = edges.slice(0, -1).map((hz, i) => {
    const start = hz >= sampleRate / 2 ? binCount : Math.min(binCount - 1, Math.max(1, Math.round(hz / binHz)))
    const end = Math.min(binCount, Math.max(start + 1, Math.round(edges[i + 1] / binHz)))
    return { start, end, gain: (0.82 + i / count * 0.28) / 255 }
  })

  // Integrate in seconds so both the level and the falling peak move at the
  // same speed on a 60 Hz laptop and a high-refresh display.
  function advance(hasSignal: boolean, dt: number) {
    const rise = 1 - Math.exp(-22 * dt)
    const fall = 1 - Math.exp(-9 * dt)
    const gravity = 1.45
    let visible = false
    for (let i = 0; i < count; i++) {
      const { start, end, gain } = ranges[i]
      let magnitude = 0
      if (hasSignal) {
        for (let j = start; j < end; j++) magnitude = Math.max(magnitude, bins[j])
      }
      const target = Math.min(1, (magnitude * gain) ** 1.18)
      const level = bars[i] + (target - bars[i]) * (target > bars[i] ? rise : fall)
      bars[i] = target === 0 && level < 0.004 ? 0 : level
      const peak = peaks[i] - (speed[i] + gravity * dt / 2) * dt
      peaks[i] = Math.max(bars[i], peak)
      speed[i] = peak > bars[i] ? speed[i] + gravity * dt : 0
      if (bars[i] > 0 || peaks[i] > 0) visible = true
    }
    return visible
  }
  return { bins, bars, peaks, advance }
}
