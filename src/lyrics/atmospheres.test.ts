import { describe, expect, test } from 'vitest'
import { PARTICLE_SCENES } from '../lib/settings'
import { createBeatAcc, accumulateBeatPcm, finalizeBeatEnvelope, sampleBeatAt, stepBeatEnvelope } from './beats'
import { AmbientCursor } from './cursorField'
import { mistBand } from './weather'
import { AMBIENT_FRAME_MS, PARTICLE_OPACITY, canvasScale, drawAtmosphere, type ExtendedPreset } from './atmospheres'

const extra = PARTICLE_SCENES.filter((name): name is ExtendedPreset =>
  !['stars', 'embers', 'bokeh'].includes(name))

function record(preset: ExtendedPreset, time: number, width = 1280, height = 720,
  envelope = { energy: .95, kick: .9 }, cursor?: AmbientCursor) {
  let depth = 0
  let maxDepth = 0
  let finite = true
  const ops: string[] = []
  const ctx = new Proxy({} as CanvasRenderingContext2D, {
    get: (_, name: string) => (...args: number[]) => {
      if (name === 'save') maxDepth = Math.max(maxDepth, ++depth)
      if (name === 'restore') depth--
      if (args.some(value => typeof value === 'number' && !Number.isFinite(value))) finite = false
      ops.push(name + ':' + args.join(':'))
      if (name === 'createLinearGradient') return { addColorStop: () => {} }
    },
    set: (_, key, value) => {
      if (key === 'globalAlpha' && !(value >= 0 && value <= 1)) finite = false
      if (key === 'globalAlpha') ops.push('alpha:' + value)
      return true
    },
  })
  drawAtmosphere(preset, { ctx, width, height, time, energy: envelope.energy, beat: envelope.kick, pearl: '#ede', accent: '#edf', glow: null, cursor })
  expect(depth).toBe(0)
  expect(maxDepth).toBeLessThanOrEqual(2)
  expect(finite).toBe(true)
  return ops
}

describe('atmosphere rendering', () => {
  test('caps draw frequency, brightness and full-screen canvas area on high DPI displays', () => {
    expect(AMBIENT_FRAME_MS).toBeGreaterThanOrEqual(1000 / 30)
    expect(PARTICLE_OPACITY.soft).toBeLessThan(PARTICLE_OPACITY.normal)
    expect(PARTICLE_OPACITY.normal).toBeLessThan(PARTICLE_OPACITY.bright)
    expect(PARTICLE_OPACITY.bright).toBeLessThanOrEqual(1)
    for (const sparks of [true, false]) {
      for (const [w, h] of [[960, 620], [1920, 1080], [3840, 2160], [7680, 4320]]) {
        const scale = canvasScale(w, h, 2.5, sparks)
        expect(w * h * scale ** 2).toBeLessThanOrEqual(sparks ? 850001 : 2100001)
      }
    }
  })
  test('budgets diffuse fog separately without blurring word sparks or rain', () => {
    for (const [w, h] of [[960, 620], [1240, 800], [3840, 2160], [7680, 4320]]) {
      const fog = canvasScale(w, h, 2, false, true)
      expect(w * h * fog ** 2).toBeLessThanOrEqual(420001)
      expect(fog).toBeLessThan(canvasScale(w, h, 2, false))
      expect(canvasScale(w, h, 2, true, true)).toBe(canvasScale(w, h, 2, true))
    }
  })

  test('fog drifts on every painted frame, including a narrow player and a tile boundary', () => {
    for (const width of [320, 625, 1120, 3840]) {
      for (let layer = 0; layer < 3; layer++) {
        let smallest = Infinity, biggest = 0, uncovered = false
        let last = mistBand(layer, width, 640, 0).left
        for (let frame = 1; frame < 6400; frame++) {
          const band = mistBand(layer, width, 640, frame / 30)
          const period = band.width / 2
          const delta = Math.abs(band.left - last)
          const advance = Math.min(delta, Math.abs(delta - period)) / period
          smallest = Math.min(smallest, advance)
          biggest = Math.max(biggest, advance)
          if (band.left > 0 || band.left + band.width < width) uncovered = true
          last = band.left
        }
        expect(smallest).toBeGreaterThan(.0001)
        expect(biggest).toBeLessThan(.0004)
        expect(uncovered).toBe(false)
      }
    }
  })

  test('a paused cloud stays put and adjacent layers move in opposite directions', () => {
    const shift = (layer: number) => mistBand(layer, 1360, 860, 1 + 1 / 30).left - mistBand(layer, 1360, 860, 1).left
    expect(mistBand(2, 1360, 860, 8)).toEqual(mistBand(2, 1360, 860, 8))
    expect(shift(0)).toBeLessThan(0)
    expect(shift(1)).toBeGreaterThan(0)
    expect(shift(2)).toBeLessThan(0)
  })

  test('the original scenes respond to real bass energy at the same playback instant', () => {
    const rate = 8000, duration = 2
    const acc = createBeatAcc(duration)
    const pcm = Float32Array.from({ length: rate * duration }, (_, i) =>
      i >= rate && i < rate * 1.08 ? .9 * Math.sin(2 * Math.PI * 85 * i / rate) : 0)
    accumulateBeatPcm(acc, [pcm], rate, 0)
    const beats = finalizeBeatEnvelope(acc)
    const envelopeAt = (ms: number) => {
      const { kick, energy } = sampleBeatAt(beats, null, duration, ms)
      return stepBeatEnvelope({ kick: 0, energy: 0 }, kick, energy, AMBIENT_FRAME_MS)
    }
    const quiet = envelopeAt(400), hit = envelopeAt(1020)
    expect(hit.kick).toBeGreaterThan(.6)
    expect(quiet.kick).toBe(0)
    for (const name of extra) {
      expect(record(name, 1, 960, 620, hit), name).not.toEqual(record(name, 1, 960, 620, quiet))
    }
  })

  test('only rain and sakura deflect when a live pointer is supplied', () => {
    for (const name of extra) {
      const pointer = new AmbientCursor()
      pointer.move(480, 310, 0)
      pointer.step(name === 'rain' ? 'rain' : 'petals', 960, 620, 1 / 30, 30)
      const normal = record(name, 1, 960, 620)
      const moved = record(name, 1, 960, 620, undefined, pointer)
      if (name === 'petals' || name === 'rain') expect(moved, name).not.toEqual(normal)
      else expect(moved, name).toEqual(normal)
    }
  })

  test('every extra scene has its own motion, repeats on pause and avoids unbounded drawing at 8K', () => {
    const signatures = new Set<string>()
    for (const style of extra) {
      const a = record(style, 1.25)
      expect(a.length).toBeGreaterThan(20)
      expect(record(style, 1.25)).toEqual(a)
      expect(record(style, 6.5)).not.toEqual(a)
      expect(record(style, 6.5, 7680, 4320).length).toBeLessThan(2200)
      signatures.add(a.slice(0, 25).join('|'))
    }
    expect(signatures.size).toBe(10)
  })

  test('tide stays smooth without vertical shoreline snapping on sudden kick spikes', () => {
    const sampleY = (beat: number, swell: number) => {
      const ys: number[] = []
      const ctx = new Proxy({} as CanvasRenderingContext2D, {
        get: (_, name: string) => (...args: number[]) => {
          if (name === 'lineTo' && args[1] < 1079) ys.push(args[1]!)
        },
        set: () => true,
      })
      drawAtmosphere('tide', {
        ctx, width: 1920, height: 1080, time: 2.5, energy: 0.4, beat, swell,
        pearl: '#ede', accent: '#edf', glow: null,
      })
      return ys
    }
    const calm = sampleY(0, 0.25)
    const kickFrame = sampleY(0.95, 0.27)
    expect(calm.length).toBeGreaterThan(100)
    const maxJump = Math.max(...calm.map((y, i) => Math.abs(y - kickFrame[i]!)))
    expect(maxJump).toBeLessThan(2)
  })
})
