import { expect, test } from 'vitest'
import { parseCssRgb, type RGB } from '../lib/color'
import { listeningPalette, silkField } from './listeningArt'

function lightness(value: string) {
  const { r, g, b } = parseCssRgb(value) as RGB
  const linear = (n: number) => n <= 10 ? n / 3294.6 : ((n / 255 + 0.055) / 1.055) ** 2.4
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

test('the card and chart follow the playing cover, including CSS rgb and hex colors', () => {
  const warm = listeningPalette('#ff5200', '#ffbc00')
  const cool = listeningPalette('rgb(0 120 255)', '#37edff')
  expect(warm).toEqual(listeningPalette('rgb(255 82 0)', '#ffbc00'))
  for (const key of ['start', 'glow', 'ink', 'end'] as const) {
    const a = parseCssRgb(warm[key])!
    const b = parseCssRgb(cool[key])!
    expect(a.r).toBeGreaterThan(a.b)
    expect(b.b).toBeGreaterThan(b.r)
  }
})

test('light and vivid covers retain readable text on the exported card', () => {
  for (const color of ['#ff0', '#fff', '#111', '#00f', '#0f0', '#f60', '#f00', '']) {
    const p = listeningPalette(color, color)
    expect((1.05 / (lightness(p.glow) + 0.05))).toBeGreaterThan(4.5)
    expect((lightness(p.end) + 0.05) / (lightness(p.ink) + 0.05)).toBeGreaterThan(4.5)
  }
})

test('decorative silk stays finite and is independent of the playback clock and colour', () => {
  for (const phase of [0, 1 / 7, .45, .99, 2.4, 6.99]) {
    const paths = silkField(phase)
    expect(paths.length).toBeLessThan(20)
    expect(paths).toEqual(silkField(phase))
    for (const { sides, centre, alpha } of paths) {
      expect(alpha).toBeGreaterThan(0)
      expect(alpha).toBeLessThanOrEqual(1)
      expect(centre).toMatch(/^M270 [\d.]+C[\d. -]+$/)
      expect(centre.split('C')[1].split(' ')).toHaveLength(36)
      expect(sides.match(/M/g)).toHaveLength(2)
      expect(sides.match(/C/g)).toHaveLength(2)
      expect(sides).not.toMatch(/NaN|Infinity|undefined/)
    }
  }
  expect(silkField(0)[7].centre).not.toBe(silkField(1)[7].centre)
})
