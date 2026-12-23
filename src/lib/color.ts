import { invoke, isTauri } from './tauri'
import { resolveArtworkSrc } from './artworkProxy'

export interface RGB {
  r: number
  g: number
  b: number
}

export function rgbToHsl({ r, g, b }: RGB): { h: number; s: number; l: number } {
  const R = r / 255
  const G = g / 255
  const B = b / 255
  const max = Math.max(R, G, B)
  const min = Math.min(R, G, B)
  const l = (max + min) / 2
  const d = max - min
  if (d === 0) return { h: 0, s: 0, l }
  const s = d / (1 - Math.abs(2 * l - 1))
  let h = 0
  if (max === R) h = ((G - B) / d) % 6
  else if (max === G) h = (B - R) / d + 2
  else h = (R - G) / d + 4
  h /= 6
  if (h < 0) h += 1
  return { h, s, l }
}

export function hslToRgb(h: number, s: number, l: number): RGB {
  const c = (1 - Math.abs(2 * l - 1)) * s
  const hp = h * 6
  const x = c * (1 - Math.abs((hp % 2) - 1))
  const [r1, g1, b1] = hp < 1 ? [c, x, 0] : hp < 2 ? [x, c, 0] : hp < 3 ? [0, c, x] : hp < 4 ? [0, x, c] : hp < 5 ? [x, 0, c] : [c, 0, x]
  const m = l - c / 2
  return { r: Math.round((r1 + m) * 255), g: Math.round((g1 + m) * 255), b: Math.round((b1 + m) * 255) }
}

const BINS = 24

export type MeshPalette = [RGB, RGB, RGB, RGB]

interface HueBin {
  w: number
  r: number
  g: number
  b: number
}

function buildHueBins(
  data: Uint8ClampedArray,
  minSat: number,
  minLight: number,
  maxLight: number,
): HueBin[] {
  const bins = Array.from({ length: BINS }, () => ({ w: 0, r: 0, g: 0, b: 0 }))
  for (let i = 0; i + 3 < data.length; i += 4) {
    if (data[i + 3] < 128) continue
    const px = { r: data[i], g: data[i + 1], b: data[i + 2] }
    const { h, s, l } = rgbToHsl(px)
    if (s < minSat || l < minLight || l > maxLight) continue
    const w = s * (1 - Math.abs(l - 0.5) * 1.2)
    if (w <= 0) continue
    const bin = bins[Math.floor(h * BINS) % BINS]
    bin.w += w
    bin.r += px.r * w
    bin.g += px.g * w
    bin.b += px.b * w
  }
  return bins
}

function binDistance(a: number, b: number): number {
  const diff = Math.abs(a - b)
  return Math.min(diff, BINS - diff)
}

function wrapHue(h: number): number {
  return ((h % 1) + 1) % 1
}

/**
 * Pure blue/indigo/violet hues (`h ≈ 0.58..0.78`) have low perceptual luminance at HSL `l = 0.52`,
 * reading as muddy dark purple on dark glass/waveforms. Lift their lightness floor smoothly.
 */
function readableLightness(h: number, l: number, baseMin = 0.52, baseMax = 0.68): number {
  const distFromIndigo = Math.min(Math.abs(h - 0.67), 1 - Math.abs(h - 0.67))
  const coolBoost = distFromIndigo < 0.14 ? Math.cos((distFromIndigo / 0.14) * (Math.PI * 0.5)) * 0.13 : 0
  return Math.min(baseMax + coolBoost * 0.5, Math.max(baseMin + coolBoost, l))
}

/** Bound actual light output, not HSL lightness: a yellow and a blue at L=.5 differ by 13×. */
export function relativeLuminance({ r, g, b }: RGB): number {
  const linear = (channel: number) => {
    const x = channel / 255
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

function boundedTone(h: number, s: number, l: number, min: number, max: number): RGB {
  const raw = hslToRgb(h, s, l)
  const light = relativeLuminance(raw)
  if (light >= min && light <= max) return raw
  // Solve in the original hue plane, only on cover changes. Never clip individual RGB channels.
  let low = light > max ? 0 : l
  let high = light > max ? l : 1
  const target = light > max ? max : min
  for (let i = 0; i < 10; i++) {
    const mid = (low + high) / 2
    if (relativeLuminance(hslToRgb(h, s, mid)) < target) low = mid
    else high = mid
  }
  return hslToRgb(h, s, light > max ? low : high)
}

// A broad, continuous rolloff around marigold keeps orange/yellow recognizable without a neon cast.
function warmth(h: number): number {
  const distance = Math.abs(h - 0.14)
  return Math.max(0, 1 - Math.min(distance, 1 - distance) / 0.18)
}

function ambientTone(h: number, saturation: number, lightness: number, peak: number): RGB {
  const warm = warmth(h)
  const sat = Math.min(0.59 - 0.17 * warm, 0.24 + 0.43 * saturation)
  return boundedTone(h, sat, Math.min(0.49, Math.max(0.33, 0.21 + lightness * 0.42)), 0.088, peak - 0.022 * warm)
}

function pickFromHistogram(
  data: Uint8ClampedArray,
  minSat: number,
  minLight: number,
  maxLight: number,
  minWeight: number,
  liftSat: number,
): RGB | null {
  const bins = buildHueBins(data, minSat, minLight, maxLight)
  const best = bins.reduce((a, b) => (b.w > a.w ? b : a))
  if (best.w < minWeight) return null
  const avg = { r: best.r / best.w, g: best.g / best.w, b: best.b / best.w }
  const { h, s, l } = rgbToHsl(avg)
  const coolExtraSat = Math.min(Math.abs(h - 0.67), 1 - Math.abs(h - 0.67)) < 0.14 ? 0.1 : 0
  const sat = Math.min(0.72 - warmth(h) * 0.18, Math.max(s, liftSat + coolExtraSat))
  // Accent is foreground or the fill behind dark button text, unlike the subdued mesh.
  return boundedTone(h, sat, readableLightness(h, l), 0.27, 0.44)
}

/** Synthesizes a rich 4-tone ambient mesh palette around a single seed color. */
export function paletteFromSeed(seed: RGB): MeshPalette {
  const { h, s } = rgbToHsl(seed)
  const sat = Math.max(s, 0.68)
  return [
    hslToRgb(h, sat, readableLightness(h, 0.54, 0.52, 0.64)),
    hslToRgb(wrapHue(h + 0.19), Math.max(sat * 0.94, 0.62), readableLightness(wrapHue(h + 0.19), 0.48, 0.46, 0.6)),
    hslToRgb(wrapHue(h - 0.23), Math.max(sat * 0.9, 0.6), readableLightness(wrapHue(h - 0.23), 0.56, 0.5, 0.64)),
    hslToRgb(wrapHue(h + 0.08), Math.min(0.9, sat * 1.05), 0.24),
  ]
}

/**
 * Extracts a 4-color ambient mesh palette (`[primary, secondary, highlight, deep]`) from RGBA pixels.
 * Captures genuine multi-color harmony (including muted warm/cool secondary regions) and synthesizes
 * clearly separated companion hues on single-hue covers so moving blobs never merge into one flat color.
 */
export function pickPalette(data: Uint8ClampedArray): MeshPalette | null {
  const vividBins = buildHueBins(data, 0.24, 0.09, 0.92)
  const broadBins = buildHueBins(data, 0.13, 0.08, 0.94)
  let primaryIdx = 0
  for (let i = 1; i < BINS; i++) {
    if (vividBins[i]!.w > vividBins[primaryIdx]!.w) primaryIdx = i
  }
  let bins = vividBins
  if (vividBins[primaryIdx]!.w < 0.5) {
    bins = broadBins
    primaryIdx = 0
    for (let i = 1; i < BINS; i++) {
      if (broadBins[i]!.w > broadBins[primaryIdx]!.w) primaryIdx = i
    }
    if (broadBins[primaryIdx]!.w < 2.0) return null
  }

  const b1 = bins[primaryIdx]!
  const h1 = rgbToHsl({ r: b1.r / b1.w, g: b1.g / b1.w, b: b1.b / b1.w })
  const primary = ambientTone(h1.h, h1.s, h1.l, 0.165)
  // Single-hue covers get adjacent, quieter companions, not synthetic complementary neon.
  const warm = warmth(h1.h)

  // Search broadBins for secondary/tertiary hues so warm cream/pastel regions pair with vivid focal patches
  const refWeight = Math.max(b1.w, broadBins[primaryIdx]!.w * 0.45)
  let secIdx = -1
  for (let i = 0; i < BINS; i++) {
    if (binDistance(i, primaryIdx) < 3) continue
    if (broadBins[i]!.w < refWeight * 0.08) continue
    if (secIdx < 0 || broadBins[i]!.w > broadBins[secIdx]!.w) secIdx = i
  }
  const h2 =
    secIdx >= 0
      ? rgbToHsl({
          r: broadBins[secIdx]!.r / broadBins[secIdx]!.w,
          g: broadBins[secIdx]!.g / broadBins[secIdx]!.w,
          b: broadBins[secIdx]!.b / broadBins[secIdx]!.w,
        })
      : { h: wrapHue(h1.h - 0.095), s: h1.s * 0.67, l: 0.4 }
  const secondary = ambientTone(h2.h, h2.s, h2.l, 0.135)

  let tertIdx = -1
  for (let i = 0; i < BINS; i++) {
    if (binDistance(i, primaryIdx) < 3) continue
    if (secIdx >= 0 && binDistance(i, secIdx) < 3) continue
    if (broadBins[i]!.w < refWeight * 0.06) continue
    if (tertIdx < 0 || broadBins[i]!.w > broadBins[tertIdx]!.w) tertIdx = i
  }
  // Steer gold towards rose instead of lime. Interpolating the two offsets through zero
  // collapses the third colour into the first or second on orange and yellow-green covers.
  const rose = wrapHue(h1.h - 0.185)
  const adjacent = wrapHue(h1.h + 0.115)
  const preferred = warm > 0.42 ? rose : adjacent
  const distance = Math.abs(preferred - h2.h)
  const companion = Math.min(distance, 1 - distance) > 0.065 ? preferred : preferred === rose ? adjacent : rose
  const h3 =
    tertIdx >= 0
      ? rgbToHsl({
          r: broadBins[tertIdx]!.r / broadBins[tertIdx]!.w,
          g: broadBins[tertIdx]!.g / broadBins[tertIdx]!.w,
          b: broadBins[tertIdx]!.b / broadBins[tertIdx]!.w,
        })
      : { h: companion, s: h1.s * 0.54, l: 0.52 }
  const highlight = ambientTone(h3.h, h3.s, h3.l, 0.19)
  const deep = boundedTone(h2.h, 0.32, 0.12, 0.009, 0.018)
  return [primary, secondary, highlight, deep]
}

/**
 * Picks a vivid accent from RGBA pixels: hue histogram weighted by saturation and
 * mid-lightness, ignoring gray/black/white, then lifted into a readable range.
 * Falls back to a muted-hue pass for pastel/low-saturation covers while still returning null for grayscale.
 */
export function pickAccent(data: Uint8ClampedArray): RGB | null {
  return (
    pickFromHistogram(data, 0.25, 0.1, 0.92, 0.5, 0.55) ??
    pickFromHistogram(data, 0.14, 0.08, 0.94, 2.0, 0.42)
  )
}

export const toCss = ({ r, g, b }: RGB): string => `rgb(${Math.round(r)} ${Math.round(g)} ${Math.round(b)})`

const HEX6_RE = /^#?([0-9a-f]{6})$/i
const HEX3_RE = /^#?([0-9a-f]{3})$/i
const RGB_FN_RE = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*(?:,|\s)\s*(\d+(?:\.\d+)?)\s*(?:,|\s)\s*(\d+(?:\.\d+)?)/i

/** Parses CSS hex (`#rgb` / `#rrggbb`) or `rgb(...)` / `rgba(...)` into `[0..255]` RGB. */
export function parseCssRgb(value: string): RGB | null {
  const s = value.trim()
  if (!s) return null
  const m6 = s.match(HEX6_RE)
  if (m6) {
    const h = m6[1]!
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
    }
  }
  const m3 = s.match(HEX3_RE)
  if (m3) {
    const h = m3[1]!
    return {
      r: parseInt(h[0]! + h[0]!, 16),
      g: parseInt(h[1]! + h[1]!, 16),
      b: parseInt(h[2]! + h[2]!, 16),
    }
  }
  const mRgb = s.match(RGB_FN_RE)
  if (mRgb) {
    const clamp255 = (n: number) => Math.max(0, Math.min(255, Math.round(n)))
    return {
      r: clamp255(Number(mRgb[1])),
      g: clamp255(Number(mRgb[2])),
      b: clamp255(Number(mRgb[3])),
    }
  }
  return null
}

const MAX_CACHE = 200
interface CoverColors { accent: RGB | null; palette: MeshPalette | null }
const cache = new Map<string, Promise<CoverColors | null>>()
let scratchCtx: CanvasRenderingContext2D | null = null

function getScratchCtx(): CanvasRenderingContext2D | null {
  if (scratchCtx) return scratchCtx
  const canvas = document.createElement('canvas')
  canvas.width = 32
  canvas.height = 32
  scratchCtx = canvas.getContext('2d', { willReadFrequently: true })
  return scratchCtx
}

async function decodeBlobAsImage(blob: Blob): Promise<HTMLImageElement> {
  const objectUrl = URL.createObjectURL(blob)
  try {
    const img = new Image()
    img.src = objectUrl
    await img.decode()
    return img
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

async function loadImageDirect(url: string): Promise<HTMLImageElement> {
  const img = new Image()
  img.crossOrigin = 'anonymous'
  img.referrerPolicy = 'no-referrer'
  img.src = resolveArtworkSrc(url)
  await img.decode()
  return img
}

async function loadBitmap(url: string): Promise<ImageBitmap | HTMLImageElement> {
  if (isTauri() && url.startsWith('https://')) {
    try {
      const bytes = await invoke<ArrayBuffer>('proxy_fetch', { url })
      const blob = new Blob([bytes])
      if (typeof createImageBitmap === 'function') {
        try {
          return await createImageBitmap(blob)
        } catch {
          return await decodeBlobAsImage(blob)
        }
      }
      return await decodeBlobAsImage(blob)
    } catch {
      return await loadImageDirect(url)
    }
  }
  return await loadImageDirect(url)
}

/** One bounded LRU and one decode for the player, hero, wallpaper and lyrics combined. */
function coverColors(url: string): Promise<CoverColors | null> {
  const existing = cache.get(url)
  if (existing) {
    cache.delete(url)
    cache.set(url, existing)
    return existing
  }
  const request = loadBitmap(url).then((src) => {
    try {
      const ctx = getScratchCtx()
      if (!ctx) return null
      ctx.clearRect(0, 0, 32, 32)
      ctx.drawImage(src, 0, 0, 32, 32)
      const pixels = ctx.getImageData(0, 0, 32, 32).data
      return { accent: pickAccent(pixels), palette: pickPalette(pixels) }
    } finally {
      if ('close' in src && typeof src.close === 'function') src.close()
    }
  }).catch(() => {
    // Do not evict a newer request if this one fell out of the LRU while loading.
    if (cache.get(url) === request) cache.delete(url)
    return null
  })
  if (cache.size >= MAX_CACHE) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(url, request)
  return request
}

export async function artworkAccent(url: string | undefined): Promise<RGB | null> {
  return url ? (await coverColors(url))?.accent ?? null : null
}

export async function artworkPalette(url: string | undefined): Promise<MeshPalette | null> {
  return url ? (await coverColors(url))?.palette ?? null : null
}
