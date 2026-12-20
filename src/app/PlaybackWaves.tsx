import { useEffect, useMemo, useRef, type CSSProperties } from 'react'
import { useWindowVisibility } from '../lib/windowVisibility'
import { sampleBeatAt } from '../lyrics/beats'
import { readPlaybackLevel } from '../player/equalizer'
import { volumeToGain } from '../player/logic'
import { createPlaybackPulse } from '../player/playbackPulse'
import { isEngineAttachedTo, livePlaybackPositionMs, usePlayer } from '../player/store'
import { useWaveform } from '../player/waveformStore'
import s from './NowPlaying.module.css'

const SIZE = 96
const POINTS = 12
const directions = Array.from({ length: POINTS }, (_, i) => {
  const angle = 2 * Math.PI * i / POINTS
  return { angle, x: Math.cos(angle), y: Math.sin(angle) }
})

function playbackSignal(trackKey: string) {
  const player = usePlayer.getState()
  const live = isEngineAttachedTo(trackKey) ? readPlaybackLevel() : null
  if (live !== null) {
    // The element's volume reaches the meters too. Keep quiet listening reactive.
    const rms = live / Math.max(.0001, volumeToGain(player.volume))
    return { energy: 1 - Math.exp(-6.2 * rms), kick: 0 }
  }
  const wave = useWaveform.getState()
  if (wave.key !== trackKey || player.current?.key !== trackKey) return null
  // Spotify's placeholder seek bars are seeded from the track ID, not audio.
  if (player.current.service === 'spotify' && !wave.beats) return null
  return sampleBeatAt(wave.beats, wave.peaks, player.duration || player.current.duration, livePlaybackPositionMs(trackKey))
}

// Join adjacent midpoints with the radial samples as control points. The seam
// shares a tangent on both sides, even when a drum hit changes the radius.
function contour(ctx: CanvasRenderingContext2D, points: Float32Array, phase: number, radius: number, spread: number) {
  for (let i = 0; i < POINTS; i++) {
    const { angle, x, y } = directions[i]
    const ripple = .54 * Math.sin(3 * angle + phase) + .29 * Math.sin(4 * angle - phase * 1.37)
      + .17 * Math.cos(2 * angle + phase * .71)
    const r = radius + spread * ripple
    points[2 * i] = x * r
    points[2 * i + 1] = y * r
  }
  ctx.beginPath()
  const last = points.length - 2
  ctx.moveTo((points[last] + points[0]) / 2, (points[last + 1] + points[1]) / 2)
  for (let i = 0; i < points.length; i += 2) {
    const next = (i + 2) % points.length
    ctx.quadraticCurveTo(points[i], points[i + 1], (points[i] + points[next]) / 2, (points[i + 1] + points[next + 1]) / 2)
  }
  ctx.fill()
}

export function PlaybackWaves({ active, trackKey, palette }: {
  active: boolean
  trackKey: string
  palette?: CSSProperties
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  const visible = useWindowVisibility(st => st.visible)
  const running = active && visible
  const pulse = useMemo(() => createPlaybackPulse(), [trackKey])
  useEffect(() => {
    const canvas = ref.current
    if (!running || !canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const pixels = Math.round(SIZE * Math.min(2, window.devicePixelRatio || 1))
    if (canvas.width !== pixels || canvas.height !== pixels) canvas.width = canvas.height = pixels
    ctx.setTransform(pixels / SIZE, 0, 0, pixels / SIZE, pixels / 2, pixels / 2)
    const style = getComputedStyle(canvas)
    const baseColor = style.color || '#ffffff'
    const tint = ctx.createLinearGradient(-30, -30, 30, 30)
    tint.addColorStop(0, baseColor)
    tint.addColorStop(1, style.getPropertyValue('--art-c2').trim() || baseColor)
    ctx.fillStyle = tint
    const points = new Float32Array(2 * POINTS)
    let last = performance.now()
    let frame = 0
    const draw = (now: number) => {
      const dt = Math.max(0, Math.min(64, now - last))
      last = now
      const sample = playbackSignal(trackKey)
      const { phase, energy, kick } = pulse.advance(sample?.energy ?? 0, sample?.kick ?? 0, dt)
      const breathe = energy > 0 ? Math.sin(phase * .85) * .7 * energy : 0
      const lift = 4.0 * energy + 6.0 * kick + breathe
      ctx.clearRect(-SIZE / 2, -SIZE / 2, SIZE, SIZE)
      ctx.globalAlpha = .42 + .12 * energy + .16 * kick
      contour(ctx, points, phase, 30.0 + lift, 2.2 + 1.9 * energy + 2.0 * kick)
      ctx.globalAlpha = .64 + .10 * kick
      contour(ctx, points, 1.7 - phase * 1.12, 29.0 + lift * .78, 2.0 + 1.8 * energy + 1.6 * kick)
      frame = requestAnimationFrame(draw)
    }
    frame = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(frame)
  }, [running, trackKey, palette, pulse])

  return <canvas aria-hidden="true" ref={ref} className={s.playWaves} style={palette} data-running={running || undefined} />
}
