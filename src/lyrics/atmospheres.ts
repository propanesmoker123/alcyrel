import { mist, rain } from './weather'
import type { ParticleLevel } from '../lib/settings'
import type { AmbientCursor } from './cursorField'
import type { ConcreteParticleStyle } from './effects'

export const PARTICLE_OPACITY: Record<ParticleLevel, number> = { soft: .48, normal: .8, bright: 1 }
export const AMBIENT_FRAME_MS = 1000 / 30

/** Limit the actual fill rate, not just the CSS size of the canvas. */
export function canvasScale(width: number, height: number, dpr: number, sparks: boolean, mist = false) {
  // Fog consists of diffuse overlapping 320×112 textures. Full-resolution overdraw
  // adds no detail; keep crisp rain, stars, petals and foreground sparks independent.
  const budget = sparks ? 850_000 : mist ? 420_000 : 2_100_000
  return Math.min(dpr || 1, sparks ? 2 : mist ? .65 : 1.5, Math.sqrt(budget / Math.max(1, width * height)))
}

export interface Scene {
  ctx: CanvasRenderingContext2D
  width: number
  height: number
  time: number
  energy: number
  beat: number
  /** Slow-inertia water swell for `tide`; defaults to a damped blend of energy & beat. */
  swell?: number
  accent: string
  pearl: string
  glow: HTMLCanvasElement | null
  cursor?: AmbientCursor
}

export type ExtendedPreset = Exclude<ConcreteParticleStyle, 'bokeh' | 'stars' | 'embers'>

const TAU = 2 * Math.PI
const frac = (value: number) => value - Math.floor(value)
const density = (s: Scene, min: number, max: number, pixels: number) =>
  Math.max(min, Math.min(max, Math.round(s.width * s.height / pixels)))

/** Deterministic low-discrepancy placement: no random respawns or changes during pause. */
const seeds = Array.from({ length: 104 }, (_, i) => ({
  x: frac((i + 1) * .61803399),
  y: frac((i + 1) * .75487766),
  phase: frac((i + 1) * .41421356) * TAU,
  z: .24 + frac((i + 1) * .56984029) * .76,
}))

function dot(ctx: CanvasRenderingContext2D, x: number, y: number, radius: number) {
  ctx.beginPath()
  ctx.arc(x, y, radius, 0, TAU)
  ctx.fill()
}

function halo(s: Scene, x: number, y: number, radius: number, alpha: number) {
  if (!s.glow) return
  s.ctx.globalAlpha = alpha
  s.ctx.drawImage(s.glow, x - radius, y - radius, radius * 2, radius * 2)
}

// The fill and four filament strokes follow the same ridge. Keep the samples
// at JS number precision; this synchronous painter reuses them across bands.
const maxAuroraSteps = 74
const ridge = new Float64Array(maxAuroraSteps + 1)
const spacing = new Float64Array(maxAuroraSteps + 1)

function aurora(s: Scene) {
  const { ctx, width: w, height: h, time: t, energy, accent } = s
  const steps = Math.min(maxAuroraSteps, Math.max(32, Math.ceil(w / 26)))
  for (let i = 0; i <= steps; i++) spacing[i] = 3.5 + 2 * Math.cos(i / steps * 14 - t * .36)
  for (let band = 0; band < 3; band++) {
    const base = h * (.18 + band * .115)
    const gradient = ctx.createLinearGradient(0, base - h * .35, 0, base + h * .145)
    gradient.addColorStop(0, 'transparent')
    gradient.addColorStop(.63, band === 0 ? '#8394fc' : band === 1 ? '#6fe6cd' : accent)
    gradient.addColorStop(1, 'transparent')
    ctx.beginPath()
    ctx.moveTo(0, -h * .1)
    for (let i = 0; i <= steps; i++) {
      const u = i / steps
      const y = base + h * (
        .075 * Math.sin(u * 7 + t * .24 + band * 1.7) +
        .037 * Math.sin(u * 13 - t * .32 + band * 1.4) +
        .019 * Math.cos(u * 17 + t * .51)
      )
      ridge[i] = y
      ctx.lineTo(u * w, y)
    }
    ctx.lineTo(w, -h * .1)
    ctx.closePath()
    ctx.fillStyle = gradient
    ctx.globalAlpha = .2 + energy * .08
    ctx.fill()
    ctx.strokeStyle = band === 1 ? '#8cfde6' : accent
    ctx.lineWidth = 1.2
    for (let j = 0; j < 4; j++) {
      ctx.beginPath()
      for (let i = 0; i <= steps; i++) {
        const u = i / steps
        const y = ridge[i]! - j * spacing[i]!
        ctx.lineTo(u * w, y)
      }
      ctx.globalAlpha = .16 / (1 + j)
      ctx.stroke()
    }
  }
}

function petals(s: Scene) {
  const { ctx, width: w, height: h, time: t, energy } = s
  const count = density(s, 23, 45, 30000)
  // Three lacquer tones, a fine fold and a lit edge. A few nearer blossoms
  // carry a flower centre and five petals; most of the scene stays airy.
  const petal = (depth: number, tone: number) => {
    ctx.fillStyle = tone === 0 ? '#ffe0e2' : tone === 1 ? '#ffc2da' : '#ffbbca'
    ctx.beginPath()
    ctx.moveTo(0, .85)
    ctx.bezierCurveTo(-1.2, .02, -.68, -1.23, -.05, -.7)
    ctx.bezierCurveTo(.43, -1.24, 1.15, -.07, 0, .85)
    ctx.fill()
    if (depth < .36) return
    ctx.fillStyle = '#eb77a390'
    ctx.beginPath()
    ctx.moveTo(0, .85)
    ctx.quadraticCurveTo(-.2, .22, -.05, -.7)
    ctx.quadraticCurveTo(.77, -.18, 0, .85)
    ctx.fill()
    ctx.lineWidth = .071
    ctx.strokeStyle = '#fff5efc0'
    ctx.beginPath()
    ctx.moveTo(-.43, -.61)
    ctx.quadraticCurveTo(-.77, -.06, -.07, .64)
    ctx.stroke()
  }
  for (let i = 0; i < count; i++) {
    const p = seeds[i]!
    const drift = t * (.27 + p.z * .12) + p.phase
    const sway = Math.sin(drift)
    const x0 = p.x * w + 49 * sway + 14 * Math.sin(t * .7 + p.x * 8)
    const y0 = frac(p.y + t * (.017 + .028 * p.z)) * (h + 64) - 32
    const gust = s.cursor?.deflect(i, x0, y0, .54 + .46 * p.z)
    const x = gust?.x ?? x0, y = gust?.y ?? y0
    const size = (4 + 6.3 * p.z) * (1 + energy * .075)
    const flower = i % 11 === 4
    if (flower) halo(s, x, y, 18 + 9 * p.z, .14)
    ctx.save()
    ctx.translate(x, y)
    ctx.rotate(t * (.21 + p.z * .42) + p.phase + .37 * sway + (x - x0) * .023)
    ctx.globalAlpha = .3 + p.z * .46
    if (flower) {
      const radius = 4.65 + p.z * 2.8
      ctx.scale(radius * (.88 + .1 * sway), radius)
      for (let n = 0; n < 5; n++) {
        ctx.rotate(TAU / 5)
        ctx.translate(0, -.84)
        petal(.3, n % 3)
        ctx.translate(0, .84)
      }
      ctx.fillStyle = '#fff0ac'
      dot(ctx, 0, 0, .31)
    } else {
      ctx.scale(size * (.55 + .26 * Math.cos(t * 1.08 + p.phase)), size)
      petal(p.z, i % 3)
    }
    ctx.restore()
  }
}

function orbits(s: Scene) {
  const { ctx, width: w, height: h, time: t, energy, beat, accent, pearl } = s
  ctx.translate(w * .42, h * .52)
  ctx.rotate(-.32 + .085 * Math.sin(t * .15))
  for (let i = 0; i < 5; i++) {
    const rx = w * (.3 + i * .072)
    const ry = h * (.24 + i * .057)
    const rotation = i * .078 + .034 * Math.sin(.31 * t + i)
    ctx.save()
    ctx.rotate(rotation)
    ctx.strokeStyle = i % 2 ? accent : pearl
    ctx.globalAlpha = .14
    ctx.lineWidth = i % 2 ? 1.4 : .8
    ctx.beginPath()
    ctx.ellipse(0, 0, rx, ry, 0, 0, TAU)
    ctx.stroke()
    for (let j = 0; j < 5; j++) {
      const angle = i * 2.13 + j * TAU / 5 + t * (.085 + i * .016) * (i % 2 ? 1 : -1)
      const x = rx * Math.cos(angle)
      const y = ry * Math.sin(angle)
      const r = (j === 0 ? 3.2 : 1.7) * (1 + beat * .16)
      halo(s, x, y, r * 5, .38 + energy * .15)
      ctx.globalAlpha = j === 0 ? .85 : .48
      ctx.fillStyle = j % 2 ? '#fbe5bc' : '#f7f4ff'
      dot(ctx, x, y, r)
    }
    ctx.restore()
  }
}

function fireflies(s: Scene) {
  const { ctx, width: w, height: h, time: t, energy } = s
  const count = density(s, 22, 52, 30000)
  ctx.lineCap = 'round'
  for (let i = 0; i < count; i++) {
    const p = seeds[i]!
    const angle = p.phase + t * (.31 + .34 * p.z)
    const cx = p.x * w, cy = p.y * h
    const x = cx + Math.cos(angle) * 44, y = cy + Math.sin(angle * 1.75) * 32
    const light = .45 + .28 * Math.sin(t * .85 + p.phase) + .11 * energy
    const size = 1.1 + 1.5 * p.z
    ctx.globalAlpha = light * .48
    ctx.strokeStyle = '#eaff91'
    ctx.lineWidth = size * .8
    ctx.beginPath()
    for (let j = 0; j <= 4; j++) {
      const a = angle - j * .072
      ctx.lineTo(cx + Math.cos(a) * 44, cy + Math.sin(a * 1.75) * 32)
    }
    ctx.stroke()
    halo(s, x, y, size * 8, light * .68)
    ctx.fillStyle = i % 2 ? '#f3ff9f' : '#ffe590'
    ctx.globalAlpha = light * .24
    dot(ctx, x, y, size * 2.2)
    ctx.globalAlpha = light
    dot(ctx, x, y, size)
  }
}

function snow(s: Scene) {
  const { ctx, width: w, height: h, time: t, energy } = s
  const count = density(s, 50, 104, 15100)
  ctx.strokeStyle = '#e1f4ff'
  ctx.fillStyle = '#eefbff'
  ctx.lineCap = 'round'
  for (let i = 0; i < count; i++) {
    const p = seeds[i]!
    const x = p.x * w + Math.sin(t * .57 + p.phase) * (10 + 28 * p.z)
    const y = frac(p.y + t * (.018 + .041 * p.z)) * (h + 24) - 12
    ctx.globalAlpha = .24 + .41 * p.z + energy * .08
    if (i % 5 !== 0) {
      dot(ctx, x, y, .42 + p.z * 1.44)
      continue
    }
    ctx.save()
    ctx.translate(x, y)
    ctx.rotate(t * .28 + p.phase)
    const r = 2 + p.z * 5
    ctx.lineWidth = .7 + .54 * p.z
    ctx.beginPath()
    for (let j = 0; j < 6; j++) {
      ctx.rotate(TAU / 6)
      ctx.moveTo(0, 0)
      ctx.lineTo(0, r)
      ctx.moveTo(-r * .24, r * .73)
      ctx.lineTo(0, r * .48)
      ctx.lineTo(r * .24, r * .73)
    }
    ctx.stroke()
    ctx.restore()
  }
}

function tide(s: Scene) {
  const { ctx, width: w, height: h, time: t, energy, beat, accent, pearl } = s
  const points = Math.min(92, Math.max(36, Math.round(w / 22)))
  // Heavy-water swell: rolling motion without sudden vertical snapping on bass hits.
  // Beat transients shimmer gently along the top crests instead of jerking the whole shoreline.
  const swell = Math.max(0, Math.min(1, s.swell ?? (energy * 0.55 + beat * 0.12)))
  const drift = t * 0.56
  const shimmer = Math.max(0, Math.min(1, beat * 0.38 + swell * 0.35))
  for (let i = 0; i < 6; i++) {
    const color = i % 3 === 0 ? '#84ddec' : i % 3 === 1 ? accent : pearl
    const layerWeight = 1 - i * 0.1
    const amplitude = (0.032 + swell * 0.013) * layerWeight
    const lag = i * 0.82
    const baseline = 0.815 + i * 0.024 - swell * 0.008 * layerWeight
    ctx.strokeStyle = color
    ctx.fillStyle = color
    ctx.lineWidth = (0.95 + (i % 3) * 0.32) + (i < 2 ? shimmer * 0.42 : 0)
    ctx.beginPath()
    for (let j = 0; j <= points; j++) {
      const u = j / points
      const primary = Math.sin(u * 7.2 + lag + drift * (1 - i * 0.06))
      const secondary = 0.38 * Math.cos(u * 13.5 - t * (0.42 - i * 0.025) + i * 0.45)
      const y = h * (baseline + amplitude * (primary + secondary))
      ctx.lineTo(u * w, y)
    }
    ctx.globalAlpha = Math.min(0.6, 0.28 - i * 0.026 + (i < 2 ? shimmer * 0.11 : swell * 0.035))
    ctx.stroke()
    ctx.lineTo(w, h)
    ctx.lineTo(0, h)
    ctx.closePath()
    ctx.globalAlpha = 0.042 + swell * 0.012
    ctx.fill()
  }
}

function constellations(s: Scene) {
  const { ctx, width: w, height: h, time: t, energy, accent } = s
  const clusters = density(s, 7, 14, 129000)
  ctx.lineWidth = .95
  ctx.strokeStyle = accent
  ctx.fillStyle = '#e4ecff'
  // Five links per constellation, never an all-pairs distance check.
  for (let i = 0; i < clusters; i++) {
    const base = seeds[i]!
    const cx = base.x * w + Math.sin(t * .15 + i) * 39
    const cy = base.y * h + Math.cos(t * .18 + i) * 21
    let prevX = cx, prevY = cy
    for (let j = 0; j < 5; j++) {
      const node = seeds[i * 5 + j]!
      const a = node.phase + t * .066
      const x = cx + Math.cos(a) * (32 + node.z * 56)
      const y = cy + Math.sin(a) * (22 + node.z * 44)
      ctx.globalAlpha = .27 + energy * .07
      ctx.beginPath()
      ctx.moveTo(prevX, prevY)
      ctx.lineTo(x, y)
      ctx.stroke()
      halo(s, x, y, 10 + 5 * node.z, .45)
      ctx.globalAlpha = .55 + .25 * node.z
      dot(ctx, x, y, 1.05 + 1.22 * node.z)
      prevX = x
      prevY = y
    }
  }
}

function meteors(s: Scene) {
  const { ctx, width: w, height: h, time: t, energy, accent, pearl } = s
  ctx.fillStyle = pearl
  for (let i = 0; i < 45; i++) {
    const p = seeds[i]!
    ctx.globalAlpha = .22 + .32 * p.z
    dot(ctx, w * p.x, h * p.y, .45 + p.z)
  }
  ctx.lineCap = 'round'
  for (let i = 0; i < 11; i++) {
    const p = seeds[i]!
    const u = frac(p.y + t * (.087 + .042 * p.z))
    const x = (p.x + .24 - u * .51) * w
    const y = (u * 1.24 - .12) * h
    const fade = Math.sin(u * Math.PI)
    const trail = 48 + p.z * 83
    ctx.strokeStyle = i % 2 ? accent : pearl
    ctx.lineWidth = .52 + p.z * 1.26
    for (let j = 0; j < 5; j++) {
      const segment = j / 5 * trail
      const next = (j + 1) / 5 * trail
      ctx.globalAlpha = fade * (.49 - .091 * j)
      ctx.beginPath()
      ctx.moveTo(x + segment * .51 * w / (1.24 * h), y - segment)
      ctx.lineTo(x + next * .51 * w / (1.24 * h), y - next)
      ctx.stroke()
    }
    halo(s, x, y, 9 + p.z * 6, fade * .66)
    ctx.globalAlpha = (.58 + energy * .12) * fade
    dot(ctx, x, y, 1 + p.z * 1.4)
  }
}

const renderers = { rain, mist, aurora, petals, orbits, fireflies, snow, tide, constellations, meteors } satisfies Record<ExtendedPreset, (s: Scene) => void>

export function drawAtmosphere(preset: ExtendedPreset, scene: Scene) {
  scene.ctx.save()
  renderers[preset](scene)
  scene.ctx.restore()
}
