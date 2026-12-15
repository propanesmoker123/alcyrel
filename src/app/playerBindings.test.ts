import { describe, expect, it } from 'vitest'
import { playerBinding } from './playerBindings'

const alt = { altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, isComposing: false, defaultPrevented: false }
describe('shortcuts local to the audio player', () => {
  it.each([['KeyK', 'toggle'], ['KeyT', 'time'], ['KeyB', 'passage'], ['KeyC', 'cover']])('physical %s', (code, action) => {
    expect(playerBinding({ ...alt, code })).toBe(action)
    for (const flags of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { defaultPrevented: true },
      { altKey: false }, { isComposing: true }]) expect(playerBinding({ ...alt, code, ...flags })).toBeNull()
  })
  it('only claims modified slash; no typing, browser or global shortcuts', () => {
    for (const code of ['Slash', 'NumpadDivide']) {
      const shortcut = { ...alt, altKey: false, ctrlKey: true, code }
      expect(playerBinding(shortcut)).toBe('guide')
      expect(playerBinding({ ...shortcut, ctrlKey: false, metaKey: true })).toBe('guide')
      for (const flags of [{ ctrlKey: false }, { altKey: true }, { metaKey: true }, { shiftKey: true }, { isComposing: true }]) {
        expect(playerBinding({ ...shortcut, ...flags })).toBeNull()
      }
    }
    for (const code of ['Slash', 'KeyF', 'Space', 'Tab', 'ArrowUp', 'ArrowLeft', 'Enter', 'F3', 'Escape', 'constructor', '']) {
      expect(playerBinding({ ...alt, code })).toBeNull()
      if (code !== 'Slash') expect(playerBinding({ ...alt, code, altKey: false, ctrlKey: true })).toBeNull()
    }
  })
})
