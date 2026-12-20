import { describe, expect, it } from 'vitest'
import { PARTICLE_SCENES } from '../lib/settings'
import { AmbientCursor, isCursorPreset, CURSOR_PROFILES, type CursorPreset } from './cursorField'

describe('the ambient cursor', () => {
  it('reserves pointer input for rain and sakura only', () => {
    expect(PARTICLE_SCENES.filter(isCursorPreset)).toEqual(['rain', 'petals'])
    expect(Object.keys(CURSOR_PROFILES).sort()).toEqual(['petals', 'rain'])
    expect(isCursorPreset('off')).toBe(false)
  })

  it('pushes rain down and lifts sakura petals', () => {
    const frames = (preset: CursorPreset, px: number, py: number) => {
      const pointer = new AmbientCursor()
      let end = { x: px, y: py }
      pointer.move(450, 320, 0)
      for (let i = 1; i < 10; i++) {
        pointer.step(preset, 970, 660, 1/30, i * 1000/30)
        end = { ...pointer.deflect(0, px, py) }
      }
      return end
    }
    expect(frames('petals', 450, 320).y).toBeLessThan(316)
    expect(frames('rain', 450, 320).y).toBeGreaterThan(328)
  })

  it('never sends a particle to infinity at the core or jumps with a bad sample', () => {
    for (const style of PARTICLE_SCENES.filter(isCursorPreset)) {
      const pointer = new AmbientCursor()
      pointer.move(400, 240, 0)
      for (let i = 0; i < 39; i++) {
        pointer.move(-Infinity, NaN, i * 34)
        pointer.step(style, 960, 600, .2, i * 34)
        const moved = pointer.deflect(143, 400, 240, 1)
        expect(Math.hypot(moved.x - 400, moved.y - 240)).toBeLessThan(160)
      }
    }
  })

  it('settles to rest after leaving or remaining still, clearing offsets on preset change', () => {
    for (const leave of [true, false]) {
      const pointer = new AmbientCursor()
      pointer.move(460, 315, 0)
      for (let i = 1; i < 12; i++) {
        pointer.step('petals', 960, 660, 1/30, i * 1000/30)
        pointer.deflect(0, 510, 325)
      }
      if (leave) pointer.leave()
      expect(pointer.active).toBe(true)
      const after = pointer.strength
      pointer.step('petals', 960, 660, 1/30, 400)
      expect(pointer.strength).toBeGreaterThan(after * .5)
      const fresh = { ...pointer.deflect(0, 510, 325) }
      expect(fresh.x).toBeGreaterThan(512)
      for (let i = 13; i < 140; i++) {
        pointer.step('petals', 960, 660, 1/30, i * 1000/30)
        pointer.deflect(0, 510, 325)
      }
      expect(pointer.active).toBe(false)
      expect(pointer.deflect(0, 510, 325)).toEqual({ x: 510, y: 325 })
      pointer.step('rain', 960, 660, 1/30, 5000)
      expect(pointer.deflect(0, 510, 325)).toEqual({ x: 510, y: 325 })
    }
  })
})
