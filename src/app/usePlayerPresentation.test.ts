import { describe, expect, test } from 'vitest'
import { coverTransform, playerSheetMotion } from './usePlayerPresentation'

describe('player sheet', () => {
  test('slides up from the bottom and returns on the same spring without fading the list', () => {
    const opening = playerSheetMotion(true, false)
    const closing = playerSheetMotion(false, false)
    expect(opening.initial).toEqual({ y: '100%', opacity: 1 })
    expect(opening.animate).toEqual({ y: '0%', opacity: 1 })
    expect(closing.animate).toEqual(opening.initial)
    expect(opening.transition).toMatchObject({ type: 'spring' })
    expect(closing.transition).toEqual(opening.transition)
  })

  test('keeps the sheet stationary with reduced motion or low power enabled', () => {
    const opening = playerSheetMotion(true, true)
    expect(opening.initial).toEqual({ y: '0%', opacity: 0 })
    expect(opening.animate).toEqual({ y: '0%', opacity: 1 })
    expect(playerSheetMotion(false, true).animate).toEqual(opening.initial)
  })
})

describe('cover entrance', () => {
  const mini = { left: 306, top: 540, width: 52, height: 52 }
  test('aligns the center and scale of the full cover with the mini-player', () => {
    const full = { left: 145, top: 80, width: 208, height: 208 }
    expect(coverTransform(mini, full)).toBe('translate3d(83px,382px,0) scale(0.25)')
  })

  test('keeps fractional coordinates when Windows scales the window', () => {
    const full = { left: 310.5, top: 68.25, width: 416, height: 416 }
    expect(coverTransform(mini, full)).toBe('translate3d(-186.5px,289.75px,0) scale(0.125)')
  })

  test('skips the animation if either surface is hidden', () => {
    expect(coverTransform({ ...mini, height: 0 }, mini)).toBeNull()
    expect(coverTransform(mini, { ...mini, width: 0 })).toBeNull()
  })
})
