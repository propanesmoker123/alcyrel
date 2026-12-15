import { afterEach, expect, test, vi } from 'vitest'
import { animateHeart } from './likeFeedback'

afterEach(() => vi.unstubAllGlobals())

test.each([
  { lowPower: false, reduced: false, calls: 1 },
  { lowPower: true, reduced: false, calls: 0 },
  { lowPower: false, reduced: true, calls: 0 },
])('heart feedback with lowPower=$lowPower and reduced motion=$reduced', ({ lowPower, reduced, calls }) => {
  const animate = vi.fn()
  vi.stubGlobal('document', { documentElement: { hasAttribute: (name: string) => name === 'data-low-power' && lowPower } })
  vi.stubGlobal('window', { matchMedia: (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' && reduced }) })
  const button = { querySelector: (selector: string) => selector === 'svg' ? { animate } : null }
  animateHeart(button as unknown as HTMLButtonElement)
  expect(animate).toHaveBeenCalledTimes(calls)
  if (calls) {
    const [frames, timing] = animate.mock.calls[0]
    expect(frames[0]).toEqual(frames.at(-1))
    expect(timing.duration).toBeLessThanOrEqual(300)
  }
})
