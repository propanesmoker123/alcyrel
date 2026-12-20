import { describe, expect, test } from 'vitest'
import { channelPulsePower, createPlaybackPulse } from './playbackPulse'

describe('playback button pulse', () => {
  test.each([44100, 48000, 96000])('uses recent samples and emphasizes the low end at %i Hz', rate => {
    const tone = (hz: number) => Float32Array.from({ length: 4096 }, (_, i) => .3 * Math.sin(2 * Math.PI * hz * i / rate))
    const bass = tone(85)
    const voice = tone(1000)
    expect(channelPulsePower(bass, rate)).toBeGreaterThan(2 * channelPulsePower(voice, rate))
    bass.fill(0, bass.length - Math.ceil(rate * .036))
    expect(channelPulsePower(bass, rate)).toBe(0)
  })

  test.each([60, 144, 240])('silence stays still and a note only attacks once at %i Hz', fps => {
    const pulse = createPlaybackPulse()
    function run(seconds: number, level: number) {
      const dt = 1000 / fps
      let peak = 0
      for (let i = 0; i < Math.round(seconds * fps); i++) {
        const { kick } = pulse.advance(level, 0, dt)
        peak = Math.max(peak, kick)
      }
      return peak
    }
    expect(run(.5, 0)).toBe(0)
    expect(pulse.advance(0, 0, 10).phase).toBe(0)
    expect(run(1.5, .35)).toBeGreaterThan(.8)
    expect(run(.5, .35)).toBe(0)
    expect(run(.07, .85)).toBeGreaterThan(.8)
    run(.45, .35)
    expect(run(.07, .85)).toBeGreaterThan(.8)
    run(1.5, 0)
    const stopped = pulse.advance(0, 0, 10).phase
    run(.6, 0)
    expect(pulse.advance(0, 0, 10).phase).toBe(stopped)
  })

  test('a timed beat can drive the outline without a live meter', () => {
    const pulse = createPlaybackPulse()
    for (let i = 0; i < 150; i++) pulse.advance(.3, 0, 10)
    expect(pulse.advance(.3, 0, 10).kick).toBe(0)
    expect(pulse.advance(.3, 1, 16).kick).toBeGreaterThan(.5)
  })

  test('moderate musical transients register visibly and steady melody keeps phase flowing smoothly', () => {
    const pulse = createPlaybackPulse()
    for (let i = 0; i < 120; i++) pulse.advance(.45, 0, 16)
    const phaseBefore = pulse.advance(.45, 0, 16).phase
    for (let i = 0; i < 30; i++) pulse.advance(.45, 0, 16)
    const phaseAfter = pulse.advance(.45, 0, 16).phase
    // Smooth audible motion even during steady vocals/melody (not frozen).
    expect(phaseAfter - phaseBefore).toBeGreaterThan(.4)

    // Moderate beat accent (+0.15 over mastered baseline 0.45) produces a noticeable pulse.
    let peak = 0
    for (let i = 0; i < 5; i++) {
      peak = Math.max(peak, pulse.advance(.6, 0, 16).kick)
    }
    expect(peak).toBeGreaterThan(.35)
  })
})
