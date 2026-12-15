import { unit } from './scrub'

const BAR = 2
const GAP = 1
export const barCount = (width: number) => Math.max(1, Math.floor((width + GAP) / (BAR + GAP)))

/** Build the silhouettes only when peaks or geometry change. The quieter
 * lower path is the reflection of the real sample, never synthetic data. */
export function waveShape(levels: number[], width: number, height: number) {
  if (width <= 0 || height <= 0 || typeof Path2D === 'undefined') return null
  const peaks = new Path2D()
  const reflection = new Path2D()
  const line = Math.round(height * .69)
  const offset = Math.floor((width + GAP - levels.length * (BAR + GAP)) / 2)
  levels.forEach((value, i) => {
    const level = value < 0 ? .045 : .066 + .934 * unit(value)
    const x = offset + i * (BAR + GAP)
    const up = Math.max(1, level * line)
    const down = Math.max(1, level * (height - line - 1))
    if (typeof peaks.roundRect === 'function') {
      peaks.roundRect(x, line - up, BAR, up, [1, 1, 0, 0])
      reflection.roundRect(x, line + 1, BAR, down, [0, 0, 1, 1])
    } else {
      peaks.rect(x, line - up, BAR, up)
      reflection.rect(x, line + 1, BAR, down)
    }
  })
  return { peaks, reflection, width, height, line, offset }
}

export function paintWave(
  canvas: HTMLCanvasElement,
  shape: NonNullable<ReturnType<typeof waveShape>>,
  accent: string,
  played: number,
  buffered: number,
  hovered: number | null,
) {
  const { width, height, line, peaks, reflection, offset } = shape
  const dpr = window.devicePixelRatio || 1
  const physicalW = Math.round(width * dpr)
  const physicalH = Math.round(height * dpr)
  if (canvas.width !== physicalW || canvas.height !== physicalH) {
    canvas.width = physicalW
    canvas.height = physicalH
  }
  const g = canvas.getContext('2d')
  if (!g) return
  g.setTransform(physicalW / width, 0, 0, physicalH / height, 0, 0)
  g.clearRect(0, 0, width, height)
  const edge = (index: number) => index > 0 ? Math.min(width, offset + index * (BAR + GAP) - .5) : 0
  const region = (from: number, to: number, color: string, alpha: number) => {
    if (from >= to) return
    g.save()
    g.beginPath()
    g.rect(edge(from), 0, edge(to) - edge(from), height)
    g.clip()
    g.fillStyle = color
    g.globalAlpha = alpha
    g.fill(peaks)
    g.globalAlpha = alpha * .4
    g.fill(reflection)
    g.restore()
  }

  const cursor = hovered ?? played
  region(0, Math.min(played, cursor), accent, 1)
  region(cursor, played, accent, .61)
  region(played, cursor, '#fff', .68)
  const rest = Math.max(played, cursor)
  region(rest, buffered, '#fff', .43)
  region(Math.max(rest, buffered), barCount(width), '#fff', .23)

  // Soft highlights on the crests and a short fade below the waterline.
  g.save()
  const tint = g.createLinearGradient(0, 0, 0, line)
  tint.addColorStop(0, '#ffffff40')
  tint.addColorStop(1, '#ffffff00')
  g.globalCompositeOperation = 'source-atop'
  g.fillStyle = tint
  g.fillRect(0, 0, width, line)
  const fade = g.createLinearGradient(0, line, 0, height)
  fade.addColorStop(0, '#00000000')
  fade.addColorStop(1, '#000000d6')
  g.globalCompositeOperation = 'destination-out'
  g.fillStyle = fade
  g.fillRect(0, line, width, height - line)
  g.restore()
}
