import { afterEach, describe, expect, test, vi } from 'vitest'

const tauriMock = vi.hoisted(() => ({
  isTauri: false,
  invoke: vi.fn(async (_cmd: string, _args?: unknown): Promise<ArrayBuffer> => new Uint8Array([1, 2, 3, 4]).buffer),
}))

vi.mock('./tauri', () => ({
  isTauri: () => tauriMock.isTauri,
  invoke: (cmd: string, args?: unknown) => tauriMock.invoke(cmd, args),
}))

const { artworkAccent, artworkPalette, paletteFromSeed, parseCssRgb, pickAccent, pickPalette, rgbToHsl, hslToRgb, relativeLuminance, toCss } = await import('./color')

function pixels(colors: [number, number, number][], each = 16): Uint8ClampedArray {
  const out = new Uint8ClampedArray(colors.length * each * 4)
  let i = 0
  for (const [r, g, b] of colors) {
    for (let k = 0; k < each; k++) {
      out[i++] = r
      out[i++] = g
      out[i++] = b
      out[i++] = 255
    }
  }
  return out
}

describe('pickAccent', () => {
  test('finds the dominant vivid hue', () => {
    const c = pickAccent(pixels([[20, 60, 230], [20, 60, 230], [20, 60, 230], [240, 200, 30]]))!
    expect(c.b).toBeGreaterThan(c.r)
    expect(c.b).toBeGreaterThan(c.g)
  })

  test('ignores near-black, near-white and gray pixels', () => {
    const c = pickAccent(pixels([[5, 5, 5], [250, 250, 250], [128, 128, 128], [128, 128, 128], [220, 30, 60]]))!
    expect(c.r).toBeGreaterThan(c.g + 60)
  })

  test('returns null for a grayscale image', () => {
    expect(pickAccent(pixels([[10, 10, 10], [120, 120, 120], [240, 240, 240]]))).toBeNull()
  })

  test('lifts dark colors into a readable accent range, including deep indigo/navy patches', () => {
    const c = pickAccent(pixels([[60, 0, 20]]))!
    const max = Math.max(c.r, c.g, c.b)
    expect(max).toBeGreaterThanOrEqual(150)

    const indigo = pickAccent(pixels([[42, 40, 115]], 24))!
    expect(indigo.b).toBeGreaterThanOrEqual(210)
    expect(rgbToHsl(indigo).l).toBeGreaterThanOrEqual(0.6)
  })

  test('skips transparent pixels', () => {
    const data = pixels([[0, 200, 0]])
    for (let i = 3; i < data.length; i += 4) data[i] = 0
    expect(pickAccent(data)).toBeNull()
  })

  test('falls back to muted/pastel hues when a cover has no high-saturation pixels while keeping grayscale null', () => {
    // Dusty muted blue (s ≈ 0.19) across enough pixels -> picks blue hue instead of null
    const mutedBlue = pickAccent(pixels([[95, 118, 142]], 64))!
    expect(mutedBlue).not.toBeNull()
    expect(mutedBlue.b).toBeGreaterThan(mutedBlue.r + 30)

    // Pure grayscale with 1 tiny noisy tinted pixel still returns null
    const grayWithNoise = new Uint8ClampedArray([
      ...pixels([[40, 40, 40], [120, 120, 120], [210, 210, 210]], 32),
      100, 118, 136, 255,
    ])
    expect(pickAccent(grayWithNoise)).toBeNull()
  })
})

describe('pickPalette', () => {
  test('extracts distinct primary and secondary hues from multi-color artwork plus a deep anchor', () => {
    const pal = pickPalette(pixels([[15, 95, 245], [15, 95, 245], [245, 75, 35], [30, 215, 160]], 24))
    expect(pal).not.toBeNull()
    const [primary, secondary, highlight, deep] = pal!
    expect(primary.b).toBeGreaterThan(primary.r + 50)
    expect(secondary.r).toBeGreaterThan(secondary.b + 50)
    expect(Math.max(highlight.g, highlight.b)).toBeGreaterThan(120)
    expect(rgbToHsl(deep).l).toBeLessThan(0.36)
  })

  test('synthesizes harmonious analogous tones on single-hue covers and returns null for grayscale', () => {
    const monoBlue = pickPalette(pixels([[20, 110, 240]], 32))
    expect(monoBlue).not.toBeNull()
    expect(monoBlue).toHaveLength(4)
    expect(monoBlue![0]).not.toEqual(monoBlue![1])

    // B&W covers return null so Wallpaper can infuse service/custom chromatic atmosphere
    expect(pickPalette(pixels([[12, 12, 12], [128, 128, 128], [242, 242, 242]], 32))).toBeNull()
  })

  test('paletteFromSeed builds 4 balanced chromatic stops from a custom hex seed', () => {
    const seeded = paletteFromSeed({ r: 255, g: 85, b: 0 })
    expect(seeded).toHaveLength(4)
    expect(seeded[0].r).toBeGreaterThan(seeded[0].b)
    expect(rgbToHsl(seeded[3]).l).toBeLessThan(0.35)
  })

  test('artworkPalette resolves null for empty URL', async () => {
    await expect(artworkPalette(undefined)).resolves.toBeNull()
  })
})

describe('cover tones on Alcyrel dark surfaces', () => {
  test('the whole hue wheel stays readable over dark ink, without fluorescent mesh stops', () => {
    const ink = relativeLuminance({ r: 16, g: 16, b: 24 })
    for (let angle = 0; angle < 360; angle += 5) {
      for (const light of [0.13, 0.5, 0.89]) {
        const { r, g, b } = hslToRgb(angle / 360, 1, light)
        const sample = pixels([[r, g, b]])
        const accent = pickAccent(sample)!
        const mesh = pickPalette(sample)!
        expect((relativeLuminance(accent) + 0.05) / (ink + 0.05)).toBeGreaterThan(5.5)
        expect(relativeLuminance(accent)).toBeLessThanOrEqual(0.44)
        expect(mesh.map(relativeLuminance).every(v => v <= 0.19)).toBe(true)
        expect(relativeLuminance(mesh[3])).toBeLessThanOrEqual(0.018)
        const delta = Math.abs(rgbToHsl(mesh[0]).h - angle / 360)
        expect(Math.min(delta, 1 - delta)).toBeLessThan(0.01)
        const third = rgbToHsl(mesh[2]).h
        for (const stop of mesh.slice(0, 2)) {
          const separation = Math.abs(rgbToHsl(stop).h - third)
          expect(Math.min(separation, 1 - separation)).toBeGreaterThan(0.065)
        }
      }
    }
  })

  test('gold and cream retain the artwork hue without a yellow-green secondary', () => {
    for (const sample of [pixels([[255, 235, 0]]), pixels([[253, 209, 163]]), pixels([[255, 136, 15]])]) {
      const [primary, secondary] = pickPalette(sample)!
      expect(primary.r).toBeGreaterThan(primary.b)
      expect(secondary.r).toBeGreaterThan(secondary.g)
      expect(rgbToHsl(primary).s).toBeLessThan(0.49)
      expect(pickPalette(sample)).toEqual(pickPalette(sample))
    }
  })
})

describe('toCss', () => {
  test('formats rgb', () => {
    expect(toCss({ r: 1, g: 2, b: 3 })).toBe('rgb(1 2 3)')
  })

  test('parses hex, short hex, space-separated rgb, and rgba strings', () => {
    expect(parseCssRgb('rgb(40 165 255)')).toEqual({ r: 40, g: 165, b: 255 })
    expect(parseCssRgb('rgba(12, 240, 128, 0.75)')).toEqual({ r: 12, g: 240, b: 128 })
    expect(parseCssRgb('#30d158')).toEqual({ r: 48, g: 209, b: 88 })
    expect(parseCssRgb('#0af')).toEqual({ r: 0, g: 170, b: 255 })
    expect(parseCssRgb('invalid')).toBeNull()
  })
})

describe('artworkAccent', () => {
  const origCreateBitmap = globalThis.createImageBitmap
  const origImage = globalThis.Image
  const origDocument = globalThis.document

  afterEach(() => {
    tauriMock.isTauri = false
    tauriMock.invoke.mockReset()
    globalThis.createImageBitmap = origCreateBitmap
    globalThis.Image = origImage
    ;(globalThis as Record<string, unknown>).document = origDocument
    vi.restoreAllMocks()
  })

  test('loads VK vkuserphoto.ru cover via proxy_fetch in Tauri and falls back to direct Image if proxy_fetch fails', async () => {
    tauriMock.isTauri = true
    const cyanPixels = pixels([[20, 225, 210]], 32)
    const purplePixels = pixels([[180, 60, 240]], 32)
    let activePixels = cyanPixels

    ;(globalThis as Record<string, unknown>).document = {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({
          clearRect() {},
          drawImage(src: { _pixels?: Uint8ClampedArray }) {
            if (src?._pixels) activePixels = src._pixels
          },
          getImageData: () => ({ data: activePixels }),
        }),
      }),
    }

    let closed = 0
    globalThis.createImageBitmap = (async () => ({
      _pixels: cyanPixels,
      close() { closed++ },
    })) as unknown as typeof createImageBitmap

    // 1. Primary Tauri path: proxy_fetch succeeds for sun9-69.vkuserphoto.ru -> extracts vivid cyan!
    const vkUrl = 'https://sun9-69.vkuserphoto.ru/impg/cyan.jpg?size=300x300'
    tauriMock.invoke.mockResolvedValueOnce(new Uint8Array([0xff, 0xd8, 0xff]).buffer)
    const [cyan, mesh] = await Promise.all([artworkAccent(vkUrl), artworkPalette(vkUrl)])
    expect(mesh).toHaveLength(4)
    expect(tauriMock.invoke).toHaveBeenCalledTimes(1)
    expect(tauriMock.invoke).toHaveBeenCalledWith('proxy_fetch', { url: vkUrl })
    expect(cyan).not.toBeNull()
    expect(cyan!.g).toBeGreaterThan(150)
    expect(cyan!.b).toBeGreaterThan(150)
    expect(closed).toBe(1)

    // 2. Fallback path: if proxy_fetch ever rejects a new CDN host, direct CORS Image still extracts color!
    const futureCdn = 'https://new-cdn.example/cover.jpg'
    tauriMock.invoke.mockRejectedValueOnce(new Error('media host not allowed'))
    class MockImage {
      crossOrigin = ''
      referrerPolicy = ''
      src = ''
      _pixels = purplePixels
      async decode() {}
    }
    globalThis.Image = MockImage as unknown as typeof Image
    const purple = await artworkAccent(futureCdn)
    expect(purple).not.toBeNull()
    expect(purple!.b).toBeGreaterThan(purple!.g + 50)
  })
})
