import { describe, expect, test } from 'vitest'
import { createSpectrum } from './eqSpectrum'

describe('equalizer spectrum animation', () => {
  function sample(fps: number) {
    const spectrum = createSpectrum([32, 125, 500, 2000, 8000, 16000], 48000, 1024)
    spectrum.bins.fill(200)
    for (let frame = 0; frame < fps / 4; frame++) spectrum.advance(true, 1 / fps)
    const high = spectrum.bars[1]
    for (let frame = 0; frame < fps / 4; frame++) spectrum.advance(false, 1 / fps)
    return { high, level: spectrum.bars[1], peak: spectrum.peaks[1] }
  }

  test.each([60, 120, 144, 240])('levels and peak fall depend on elapsed time at %i Hz', fps => {
    const reference = sample(60)
    const { high, level, peak } = sample(fps)
    expect(high).toBeGreaterThan(peak)
    expect(peak).toBeGreaterThan(level)
    expect(level).toBeGreaterThan(0)
    expect(high).toBeCloseTo(reference.high, 5)
    expect(level).toBeCloseTo(reference.level, 5)
    expect(peak).toBeCloseTo(reference.peak, 5)
  })

  test('uses the strongest bin, ignores frequencies beyond Nyquist, and settles after pause', () => {
    const spectrum = createSpectrum([100, 1000, 2000, 4000, 8000], 8000, 512)
    spectrum.bins[200] = 255
    spectrum.bins[511] = 180
    expect(spectrum.advance(true, 1 / 120)).toBe(true)
    expect(spectrum.bars[0]).toBe(0)
    expect(spectrum.bars[1]).toBeGreaterThan(spectrum.bars[2])
    expect(spectrum.bars[2]).toBeGreaterThan(0)
    expect(spectrum.bars[3]).toBe(0)
    for (let frame = 0; frame < 180; frame++) {
      spectrum.advance(false, 1 / 120)
      expect(spectrum.peaks[1]).toBeGreaterThanOrEqual(spectrum.bars[1])
    }
    expect(spectrum.advance(false, 1 / 120)).toBe(false)
    expect(spectrum.peaks.every(v => v === 0)).toBe(true)
  })
})
