import { describe, expect, test } from 'vitest'
import { EQ_PRESETS } from './equalizer'
import { EQ_FREQUENCIES, eqFilters, eqLevels, sampleResponseCurveDb, stereoMatrix } from './eqResponse'

const flat = { ...EQ_PRESETS[0], autoGain: true, preampDb: 0, enabled: true }
const single = (index: number, gain: number) => ({ ...flat, bands: EQ_FREQUENCIES.map((_, i) => i === index ? gain : 0) })

describe('Web Audio curve and headroom', () => {
  for (const rate of [22050, 32000, 44100, 48000, 96000]) {
    test('bells, shelves and unavailable centers at ' + rate + ' Hz', () => {
      for (const [i, hz] of EQ_FREQUENCIES.entries()) {
        const tone = single(i, 6)
        const data = sampleResponseCurveDb([0, hz, rate / 2], tone, rate)
        expect(data[1]).toBeCloseTo(hz >= rate / 2 ? 0 : i === 0 || i === 9 ? 3 : 6, 4)
        expect(data[0]).toBeCloseTo(i === 0 ? 6 : 0, 4)
        expect(data[2]).toBeCloseTo(i === 9 && hz < rate / 2 ? 6 : 0, 4)
        expect(eqFilters(tone, rate).every(f => f.frequency < rate / 2)).toBe(true)
      }
    })

    test('all presets keep headroom across and between bands at ' + rate + ' Hz', () => {
      const frequencies = Array.from({ length: 512 }, (_, i) => 8 * (rate / 16) ** (i / 511))
      for (const preset of EQ_PRESETS) {
        const state = { ...flat, ...preset }
        const gain = eqLevels(state, rate)
        expect(gain.peak).toBeLessThanOrEqual(0.001)
        expect(Math.max(...sampleResponseCurveDb(frequencies, state, rate)) + gain.effective).toBeLessThanOrEqual(0.001)
      }
    })
  }

  test('width preserves the center, yields mono at zero, and reserves side headroom', () => {
    for (const width of [0, 50, 100, 150, 200]) {
      const m = stereoMatrix(width)
      expect(m.direct + m.cross).toBeCloseTo(1)
      expect(m.direct - m.cross).toBeCloseTo(width / 100)
    }
    expect(eqLevels({ ...flat, stereoWidth: 200 }).effective).toBeLessThan(-6)
  })

  test('manual gain remains available; flat is neutral and invalid numbers cannot poison the curve', () => {
    expect(eqLevels(flat).effective).toBe(0)
    expect(eqLevels({ ...flat, preampDb: 8 }).effective).toBe(0)
    expect(eqLevels({ ...flat, autoGain: false, preampDb: 8 }).effective).toBe(8)
    expect(eqLevels({ ...flat, preampDb: -9 }).effective).toBe(-9)
    expect(sampleResponseCurveDb([40, 3000], { ...single(0, NaN), bassBoost: NaN, clarity: Infinity })).toEqual(new Float32Array(2))
  })
})
