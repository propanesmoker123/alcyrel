import type { Scene } from './atmospheres'

const frac = (x: number) => x - Math.floor(x)
const smooth = (x: number) => x * x * (3 - 2 * x)
const tau = Math.PI * 2
const seeds = Array.from({ length: 104 }, (_, i) => ({
  x: frac((i + .5) * .754877666), y: frac((i + .5) * .56984029),
  z: frac((i + 1) * .61803399), phase: frac((i + 1) * .41421356) * tau,
}))

/** Streaks and their reflection share a landing point. The second layer is
 * slower water clinging to glass, with a highlight, meniscus and drying trail. */
export function rain({ ctx, width: w, height: h, time: t, energy, cursor }: Scene) {
  const count = Math.max(56, Math.min(seeds.length, Math.round(w * h / 10500)))
  const wash = ctx.createLinearGradient(0, 0, 0, h)
  wash.addColorStop(0, '#476da0')
  wash.addColorStop(.45, '#101c3d')
  wash.addColorStop(.8, '#0d1d3e')
  wash.addColorStop(1, '#5288ac')
  ctx.globalAlpha = .17 + .026 * energy
  ctx.fillStyle = wash
  ctx.fillRect(0, 0, w, h)

  ctx.lineCap = 'round'
  ctx.strokeStyle = '#bddeff'
  ctx.fillStyle = '#e4f8ff'
  for (let i = 0; i < count; i++) {
    const p = seeds[i]!
    const cycle = p.y + t * (.25 + .29 * p.z)
    const u = frac(cycle)
    const landing = h * (.82 + .17 * frac(p.x * 27))
    const x = frac(p.x + Math.floor(cycle) * .381966) * (w + 16) - 8
    const fall = i % 4 === 0 ? .69 : 1
    const depth = .28 + p.z * .72
    const a = (.095 + depth * .28) * (1 + .14 * energy)
    if (u < fall) {
      const y0 = (u / fall) * (fall < 1 ? landing : h + 46) - (fall < 1 ? 0 : 21)
      const slope = .075 + .075 * p.z + .025 * Math.sin(t * .5 + p.phase)
      const x0 = x + slope * (landing - y0)
      const deflection = cursor?.deflect(i, x0, y0, depth)
      const px = deflection?.x ?? x0, y = deflection?.y ?? y0
      const len = 6 + 26 * depth * depth
      ctx.lineWidth = .54 + depth * .84
      ctx.globalAlpha = a * .75
      ctx.beginPath()
      ctx.moveTo(px + slope * len - (px - x0) * .27, y - len)
      ctx.quadraticCurveTo(px + slope * len * .63, y - len * .52, px, y)
      ctx.stroke()
      if (depth > .65) {
        ctx.globalAlpha = a * 1.38
        ctx.beginPath()
        ctx.ellipse(px, y, .65 * depth, 1.47 * depth, slope, 0, tau)
        ctx.fill()
      }
    } else {
      const life = (u - fall) / (1 - fall)
      const drop = cursor?.deflect(i, x, landing, depth * .75)
      const px = drop?.x ?? x, py = drop?.y ?? landing
      const r = 1.2 + (13 + 21 * depth) * (1 - (1 - life) ** 2)
      ctx.globalAlpha = (.38 - .11 * p.z) * (1 - life) ** 1.6
      ctx.lineWidth = 1.05
      ctx.beginPath()
      ctx.ellipse(px, py, r, 1 + r * .17, 0, 0, tau)
      if (life > .16) {
        ctx.moveTo(px + r * .58, py)
        ctx.ellipse(px, py, r * .58, .5 + r * .1, 0, 0, tau)
      }
      ctx.stroke()
      if (life < .34) {
        const lift = Math.sin(Math.PI * life / .34)
        ctx.beginPath()
        ctx.moveTo(px - 3, py - 2)
        ctx.lineTo(px - 3 - lift * 2, py - 2 - lift * 3)
        ctx.moveTo(px + 3, py - 2)
        ctx.lineTo(px + 3 + lift * 3, py - 2 - lift * 5)
        ctx.stroke()
      }
    }
  }

  const near = Math.min(26, Math.round(count * .25))
  for (let i = 0; i < near; i++) {
    const p = seeds[i * 4 + 3]!
    const progress = frac(p.y + t * (.014 + .019 * p.z))
    const y0 = (-.08 + 1.16 * progress) * h
    const x0 = p.x * w + Math.sin(progress * 36 + p.phase) * 2.2
    const drop = cursor?.deflect(i + seeds.length, x0, y0, .91)
    const x = drop?.x ?? x0, y = drop?.y ?? y0
    const r = 1.36 + 2.72 * p.z
    const slip = .5 + .5 * Math.sin(t * .54 + p.phase)
    const ry = r * (1.18 + .38 * slip)
    const fade = Math.min(1, (1 - progress) * 12, progress * 12)
    const trail = 12 + 52 * slip
    const gleam = ctx.createLinearGradient(0, y - trail, 0, y)
    gleam.addColorStop(0, 'rgba(175,215,242,0)')
    gleam.addColorStop(1, 'rgba(195,226,255,.2)')
    ctx.globalAlpha = fade
    ctx.strokeStyle = gleam
    ctx.lineWidth = r * .8
    ctx.beginPath()
    ctx.moveTo(x, y - trail)
    ctx.quadraticCurveTo(x + 1.8, y - trail * .6, x, y)
    ctx.stroke()
    ctx.globalAlpha = .36 * fade
    ctx.fillStyle = '#071a39'
    ctx.beginPath()
    ctx.ellipse(x, y, r, ry, -.07, 0, tau)
    ctx.fill()
    ctx.strokeStyle = '#abdeff'
    ctx.lineWidth = .8
    ctx.globalAlpha = .7 * fade
    ctx.beginPath()
    ctx.ellipse(x, y, r, ry, -.07, .16, 2.86)
    ctx.stroke()
    ctx.fillStyle = '#eeffff'
    ctx.beginPath()
    ctx.ellipse(x - .29 * r, y - .38 * ry, .31 * r, .26 * ry, .42, 0, tau)
    ctx.fill()
  }
}

// A very small periodic texture is made once, on first use of mist. Spatial
// detail stays soft without a full-screen blur or per-frame pixel processing.
let cloud: HTMLCanvasElement | null = null
function fogTexture() {
  if (cloud || typeof document === 'undefined') return cloud
  const canvas = document.createElement('canvas')
  const w = 320
  canvas.width = w * 2
  const h = canvas.height = 112
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  const image = ctx.createImageData(w, h)
  const table = Float32Array.from({ length: 8192 }, (_, i) => frac(Math.sin(i * 341.071) * 43758.545))
  const noise = (x: number, y: number, period: number) => {
    const ix = Math.floor(x), iy = Math.floor(y)
    const u = smooth(x - ix), v = smooth(y - iy)
    const i0 = (ix + period) % period, i1 = (i0 + 1) % period
    const row = (iy & 63) * 128, next = ((iy + 1) & 63) * 128
    return (table[row + i0]! * (1 - u) + table[row + i1]! * u) * (1 - v)
      + (table[next + i0]! * (1 - u) + table[next + i1]! * u) * v
  }
  for (let y = 0; y < h; y++) {
    const v = y / h
    const fade = Math.sin(v * Math.PI) ** 1.55
    for (let x = 0; x < w; x++) {
      const u = x / w, offset = 4 * (y * w + x)
      const warp = noise(u * 5, v * 2, 5) - .5
      const sx = u + .066 * Math.sin(v * 6 + warp * 4), sy = v + warp * .49
      const shape = .53 * noise(sx * 6, sy * 3, 6) + .26 * noise(sx * 12, sy * 6, 12)
        + .14 * noise(sx * 24, sy * 12, 24) + .07 * noise(sx * 48, sy * 24, 48)
      image.data[offset] = 153 + shape * 86
      image.data[offset + 1] = 170 + shape * 54
      image.data[offset + 2] = 250
      image.data[offset + 3] = fade * 255 * Math.max(0, (shape - .22) * 1.65)
    }
  }
  // Join repeats once, rather than compositing two translucent edges at a
  // fractional device pixel on every frame. Both halves share the same noise.
  ctx.putImageData(image, 0, 0)
  ctx.putImageData(image, w, 0)
  cloud = canvas
  return cloud
}

/** Each drifting band covers a whole viewport even when the previous repeat
 * has almost gone by. Keep the offset fractional: at this speed integer CSS
 * pixels freeze a cloud bank for several rendered frames on a narrow panel. */
export function mistBand(i: number, w: number, h: number, t: number) {
  const width = w * (1.03 + i * .23)
  const speed = i === 1 ? -.009 : .006 + i * .002
  const phase = t * speed + .29 * i + .012 * Math.sin(.11 * t + 2 * i)
  const left = -width * frac(phase)
  const top = h * ([.51, .25, -.27][i]! + .043 * Math.sin(.23 * t + 2 * i))
  return { left, top, width: width * 2, height: h * (.49 + i * .066) }
}

export function mist({ ctx, width: w, height: h, time: t, energy, accent }: Scene) {
  const texture = fogTexture()
  if (texture) {
    for (let i = 0; i < 3; i++) {
      const band = mistBand(i, w, h, t)
      ctx.globalAlpha = (.41 - .076 * i) * (1 + .14 * energy)
      ctx.drawImage(texture, band.left, band.top, band.width, band.height)
    }
  }
  // Thin shafts of colour follow the slowly curling upper edges.
  const steps = Math.min(54, Math.max(28, Math.round(w / 32)))
  for (let i = 0; i < 3; i++) {
    const y = h * (.64 + i * .112 + .025 * Math.sin(t * .21 + i))
    const bottom = Math.min(h + 1, y + h * .16 + 1)
    const tint = ctx.createLinearGradient(0, y - h * .16, 0, y + h * .16)
    tint.addColorStop(0, 'rgba(255,255,255,0)')
    tint.addColorStop(.52, i === 1 ? '#a7deff' : accent)
    tint.addColorStop(1, 'rgba(255,255,255,0)')
    ctx.fillStyle = tint
    for (let j = 0; j < 3; j++) {
      ctx.beginPath()
      for (let k = 0; k <= steps; k++) {
        const u = k / steps
        const dy = .043 * Math.sin(u * 9 - t * .24 + i * 2) + .018 * Math.sin(u * 17 + t * .16 + j * .41)
          + .011 * Math.sin(u * 28 - t * .37 + i + j * .18) + .014 * j
        ctx.lineTo(w * u, y + h * dy)
      }
      ctx.lineTo(w, bottom)
      ctx.lineTo(0, bottom)
      ctx.closePath()
      ctx.globalAlpha = .034 + energy * .006
      ctx.fill()
    }
  }
}
