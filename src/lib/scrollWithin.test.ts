import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { scrollTarget } from './scrollWithin'

// The box shows 400px, currently scrolled by 100; the element is 40px tall
const box = { top: 50, scrollTop: 100, height: 400 }

describe('scrolling one panel to an element', () => {
  test('block start puts the element at the top, minus the scroll margin', () => {
    expect(scrollTarget({ top: 350, height: 40 }, box, 'start', 0)).toBe(400)
    expect(scrollTarget({ top: 350, height: 40 }, box, 'start', 52)).toBe(348)
  })

  test('block center puts it in the middle', () => {
    expect(scrollTarget({ top: 350, height: 40 }, box, 'center', 0)).toBe(220)
  })

  test('block nearest keeps visible items stationary and scrolls minimally for offscreen items', () => {
    // Already visible inside [50..450]
    expect(scrollTarget({ top: 200, height: 40 }, box, 'nearest', 0)).toBe(100)
    // Above the viewport
    expect(scrollTarget({ top: 20, height: 40 }, box, 'nearest', 0)).toBe(70)
    // Below the viewport (offset = 440 - 50 + 100 = 490, bottom = 530 -> scrollTop = 130)
    expect(scrollTarget({ top: 440, height: 40 }, box, 'nearest', 0)).toBe(130)
  })

  test('never above the start', () => {
    expect(scrollTarget({ top: 60, height: 40 }, box, 'start', 52)).toBe(58)
    expect(scrollTarget({ top: 0, height: 40 }, { top: 50, scrollTop: 0, height: 400 }, 'start', 0)).toBe(0)
  })

  test('outer app shell uses overflow: clip so programmatic scrollIntoView cannot shift the window', () => {
    const appCss = readFileSync(new URL('../app/App.module.css', import.meta.url), 'utf8')
    const globalCss = readFileSync(new URL('../styles/global.css', import.meta.url), 'utf8')
    const settingsTsx = readFileSync(new URL('../pages/Settings.tsx', import.meta.url), 'utf8')
    expect(appCss).toMatch(/\.root\s*\{[^}]*overflow:\s*clip/s)
    expect(globalCss).toMatch(/html,\s*body,\s*#root\s*\{[^}]*overflow:\s*clip/s)
    expect(settingsTsx).not.toContain('scrollIntoView')
    expect(settingsTsx).toContain("scrollWithin(row, 'center', false)")
  })
})
