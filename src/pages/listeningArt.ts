import { pluralRu } from '../lib/format'
import { hslToRgb, parseCssRgb, rgbToHsl, toCss } from '../lib/color'
import { duration, reportTitle, type Report } from '../player/listeningReport'

export const palettes = [
  { title: 'Северное сияние', ink: '#100f26', glow: '#4d32a9', start: '#c797ff', end: '#5ee7f8' },
  { title: 'Закат', ink: '#231124', glow: '#932754', start: '#ff829f', end: '#ffcb84' },
  { title: 'Океан', ink: '#061c25', glow: '#104a83', start: '#74adff', end: '#6cfcca' },
]

export type ListeningPalette = typeof palettes[number]

/** Match the artwork hues while keeping the canvas dark enough for white text. */
export function listeningPalette(primary: string, secondary: string): ListeningPalette {
  const first = parseCssRgb(primary)
  const second = parseCssRgb(secondary)
  if (!first || !second) return { ...palettes[0], title: 'По обложке' }
  // Keep the artwork hue recognizable on a large surface. Muted covers
  // become cool grey rather than picking up the red hue of RGB(0,0,0).
  const tone = (color: typeof first, light: number, chroma: number) => {
    const { h, s } = rgbToHsl(color)
    const warmth = Math.max(0, 1 - Math.abs(h - .145) / .12)
    const hue = s < .035 ? .613 : h - warmth * .034
    const saturation = s < .035 ? .15 : Math.min(.69 - warmth * .20, .14 + s * .69)
    return toCss(hslToRgb(hue, saturation * chroma, light))
  }
  return {
    title: 'По обложке',
    ink: tone(first, .087, .56),
    glow: tone(first, .197, .73),
    start: tone(first, .695, .98),
    end: tone(second, .81, .94),
  }
}

/** Shared, non-quantitative artwork. The screen uses a small vector field;
 * exported cards still render the same curves in a full-resolution canvas. */
function silkCurve(phase: number, layer: number, t: number) {
  const drift = Math.sin(phase * 1.4) * .075
  const p = (layer - 1) * .84
  const lean = (.5 - t) * .021
  const points = [
    [.27, .73 - t*.11],
    [.47 + lean, .46 + t*.25 + p*.14],
    [.595 - lean, .665 + p*.057 - t*.17],
    [.721 + lean, .217 + drift + t*.38 + p*.10],
    [.836 - lean, .53 - t*.20 + p*.20],
    [.943 + lean, .78 - drift - t*.45 - p*.061],
    [1.076, .28 + .30*t + p*.17],
  ]
  const path = [...points[0]]
  // Use the same tangent for both sides of each join.
  for (let j = 1; j < points.length; j++) {
    const a = points[j - 2] ?? points[0], b = points[j - 1]
    const c = points[j], d = points[j + 1] ?? c
    path.push(
      b[0] + (c[0] - a[0]) / 6, b[1] + (c[1] - a[1]) / 6,
      c[0] - (d[0] - b[0]) / 6, c[1] - (d[1] - b[1]) / 6,
      c[0], c[1],
    )
  }
  return path
}

export function silkField(phase: number) {
  const curve = (layer: number, t: number) => {
    const path = silkCurve(phase, layer, t).map((v, i) => Math.round(v * (i % 2 ? 2500 : 10000)) / 10)
    return 'M' + path[0] + ' ' + path[1] + 'C' + path.slice(2).join(' ')
  }
  return Array.from({ length: 15 }, (_, i) => {
    const t = i / 14
    return { alpha: .32 + .68 * t, centre: curve(1, t), sides: curve(0, t) + curve(2, t) }
  })
}

export function drawWaves(ctx: CanvasRenderingContext2D, palette: ListeningPalette, phase: number) {
  const { width: w, height: h } = ctx.canvas
  ctx.save()
  const wash = ctx.createRadialGradient(w * .77, h * .37, 0, w * .77, h * .37, w * .48)
  wash.addColorStop(0, palette.glow)
  wash.addColorStop(1, palette.ink)
  ctx.fillStyle = wash
  ctx.fillRect(0, 0, w, h)
  const glow = (x: number, y: number, radius: number, color: string, strength: number) => {
    const light = ctx.createRadialGradient(x*w, y*h, 0, x*w, y*h, radius)
    light.addColorStop(0, color)
    light.addColorStop(1, 'transparent')
    ctx.globalAlpha = strength
    ctx.fillStyle = light
    ctx.fillRect(0, 0, w, h)
  }
  glow(.74, .22, w * .29, palette.end, .17)
  glow(.93, .73, w * .26, palette.start, .22)
  glow(.57, .92, w * .22, palette.start, .11)

  const tint = ctx.createLinearGradient(w * .29, 0, w, 0)
  tint.addColorStop(0, 'transparent')
  tint.addColorStop(.51, palette.start)
  tint.addColorStop(.8, palette.end)
  tint.addColorStop(1, palette.start)
  ctx.strokeStyle = tint
  ctx.lineWidth = Math.max(1.45, w / 930)
  for (let group = 0; group < 3; group++) {
    for (let i = 0; i < 21; i++) {
      const t = i / 20
      const path = silkCurve(phase, group, t)
      ctx.globalAlpha = (group === 1 ? .78 : .29) * (.32 + .68 * t)
      ctx.beginPath()
      ctx.moveTo(path[0] * w, path[1] * h)
      for (let j = 2; j < path.length; j += 6) {
        ctx.bezierCurveTo(
          w * path[j], h * path[j+1],
          w * path[j+2], h * path[j+3],
          w * path[j+4], h * path[j+5],
        )
      }
      ctx.stroke()
    }
  }
  const shade = ctx.createLinearGradient(0, 0, w, 0)
  shade.addColorStop(0, palette.ink)
  shade.addColorStop(.29, palette.ink)
  shade.addColorStop(.69, 'transparent')
  ctx.globalAlpha = .84
  ctx.fillStyle = shade
  ctx.fillRect(0, 0, w, h)
  ctx.restore()
}

const graphemes = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('ru') : undefined

function fit(ctx: CanvasRenderingContext2D, value: string, width: number) {
  const chars: string[] = []
  for (const part of graphemes?.segment(value) ?? value) {
    if (chars.length === 110) break
    chars.push(typeof part === 'string' ? part : part.segment)
  }
  const raw = chars.join('')
  if (raw === value && ctx.measureText(raw).width <= width) return raw
  let lo = 0, hi = chars.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (ctx.measureText(chars.slice(0, mid).join('') + '…').width <= width) lo = mid
    else hi = mid - 1
  }
  return chars.slice(0, lo).join('').trimEnd() + '…'
}

export function paintCard(ctx: CanvasRenderingContext2D, report: Report, palette: ListeningPalette, include: boolean) {
  ctx.save()
  ctx.fillStyle = palette.ink
  ctx.fillRect(0, 0, 1200, 720)
  ctx.save()
  ctx.scale(1, 485 / 720)
  drawWaves(ctx, palette, report.period % 7 + report.activeDays / report.span)
  ctx.restore()
  const shade = ctx.createLinearGradient(0, 230, 0, 485)
  shade.addColorStop(0, 'transparent')
  shade.addColorStop(1, palette.ink)
  ctx.fillStyle = shade
  ctx.fillRect(0, 230, 1200, 255)
  const text = (value: string, x: number, y: number, size: number, color = '#fff', weight = 700, width = 1100) => {
    ctx.fillStyle = color
    ctx.font = weight + ' ' + size + 'px "Inter Variable", "Segoe UI", sans-serif'
    ctx.fillText(fit(ctx, value, width), x, y)
  }

  const hasTime = report.seconds > 0
  text('Alcyrel', 60, 83, 40)
  text(report.range, 60, 141, 30, '#deddeb', 500)
  text(reportTitle(report) + ' в музыке', 60, 225, 39, palette.end)
  const plays = report.plays.toLocaleString('ru') + ' ' + pluralRu(report.plays, 'прослушивание', 'прослушивания', 'прослушиваний')
  text(hasTime ? duration(report.seconds) : plays, 56, 322, hasTime ? 85 : 70, '#fff', 750, 1020)

  const details: [string, string][] = []
  if (hasTime) details.push(['Прослушивания', report.plays.toLocaleString('ru')])
  if (report.span > 1) {
    details.push(['Дней с музыкой', String(report.activeDays)])
    if (report.longest) details.push(['Лучшая серия, дней', String(report.longest)])
  } else {
    if (report.distinctSongs) details.push(['Разных треков', report.distinctSongs.toLocaleString('ru')])
    if (report.bestHour !== null && !report.partialClock) {
      details.push(['Пик активности', String(report.bestHour).padStart(2, '0') + ':00'])
    }
  }
  if (details.length < 2) {
    const n = Object.values(report.byService).filter(s => s && (s.plays || s.seconds)).length
    if (n) details.push(['Площадок', String(n)])
  }
  for (const [i, [label, value]] of details.entries()) {
    text(value, 60 + i * 367, 436, 50)
    text(label, 60 + i * 367, 481, 27, '#deddeb', 500, 343)
  }
  ctx.fillStyle = 'rgba(255,255,255,.13)'
  ctx.fillRect(60, 526, 1080, 2)
  if (include && report.songs.length) {
    text('Трек № 1', 60, 592, 28, palette.end)
    text(report.songs[0].title, 60, 650, 38, '#fff', 650, report.artists.length ? 540 : 1080)
    if (report.artists.length) {
      text('Исполнитель № 1', 660, 592, 28, palette.end)
      text(report.artists[0].artist, 660, 650, 38, '#fff', 650, 480)
    }
  } else {
    const byHour = report.span === 1 && report.timedSeconds > 0
    const bars = byHour ? report.hours : report.buckets.map(b => hasTime ? b.seconds : b.plays)
    if (bars.length > 1 && (!byHour || !report.partialClock)) {
      const max = Math.max(...bars)
      const step = 1080 / bars.length
      const width = Math.min(115, step - 10)
      for (const [i, value] of bars.entries()) {
        const height = value ? Math.max(7, value / max * 95) : 5
        ctx.fillStyle = value ? palette.end : '#ffffff28'
        ctx.beginPath()
        ctx.roundRect(60 + step * i + (step - width) / 2, 661 - height, width, height, 5)
        ctx.fill()
      }
    } else {
      text('День с музыкой', 60, 624, 42, palette.end)
    }
  }
  ctx.restore()
}
