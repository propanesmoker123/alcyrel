import { parseCssRgb, rgbToHsl } from '../lib/color'
import type { CoverEffect } from '../lib/settings'

const TAU = Math.PI * 2
const WAVE_POINTS = 144

const ring = Array.from({ length: WAVE_POINTS }, (_, i) => {
  const angle = TAU * (i / WAVE_POINTS)
  return { x: Math.cos(angle), y: Math.sin(angle), angle }
})

// Wallpaper colours are deliberately dark. Keep their hues, raising the light
// level only on the fine strokes so they stay visible against a dark sleeve.
export function strokeColor(raw: string, fallback: string) {
  const rgb = parseCssRgb(raw)
  if (!rgb) return fallback
  const { h, s } = rgbToHsl(rgb)
  return `hsl(${360 * h} ${Math.min(96, 100 * s + 26)}% 69%)`
}

type Pulse = { kick: number; energy: number; phase: number }

export function coverPainter(
  ctx: CanvasRenderingContext2D,
  mode: Exclude<CoverEffect, 'off'>,
  width: number,
  height: number,
  coverWidth: number,
  coverHeight: number,
  colors: string[],
) {
  const size = Math.min(width, height)
  const scale = size / 400
  const radius = coverHeight / 2 + size * .012
  const tint = ctx.createConicGradient(-Math.PI * .72, 0, 0)
  tint.addColorStop(0, colors[0])
  tint.addColorStop(.33, colors[2])
  tint.addColorStop(.66, colors[1])
  tint.addColorStop(1, colors[0])
  ctx.lineJoin = ctx.lineCap = 'round'
  ctx.strokeStyle = tint

  function stroke(weight: number, opacity: number) {
    ctx.globalAlpha = opacity
    ctx.lineWidth = Math.max(.7, weight * scale)
    ctx.stroke()
  }

  return ({ energy, kick, phase }: Pulse) => {
    ctx.clearRect(-width / 2, -height / 2, width, height)
    const power = .6 * energy + .4 * kick
    if (mode === 'halo') {
      // Gradually fade a stack of coloured contours. No moving blur filter.
      const reach = 6 + 15 * power
      for (let i = 12; i >= 0; i--) {
        const d = (2 + i * reach / 12) * scale
        ctx.beginPath()
        ctx.roundRect(-coverWidth / 2 - d, -coverHeight / 2 - d, coverWidth + 2 * d, coverHeight + 2 * d, 14 + d)
        stroke(i ? reach / 4 : 1.4, i ? (.15 + .18 * power) * (1 - i / 13) ** 2 : .64 + .35 * kick)
      }
      return
    }

    for (let layer = 0; layer < 3; layer++) {
      const t = phase * (layer === 1 ? -.83 : 1) + layer * 1.9
      ctx.beginPath()
      for (const { angle, x, y } of ring) {
        const ripple = .5 + .32 * Math.sin(3 * angle + t) + .18 * Math.sin(5 * angle - t * 1.4)
        const r = radius + scale * (1 + layer * 2 + ripple * (5 + 25 * power))
        ctx.lineTo(x * r, y * r)
      }
      ctx.closePath()
      stroke(6 + 4 * power, .09)
      stroke(layer === 0 ? 2 : 1.25, .92 - layer * .19)
    }
  }
}
