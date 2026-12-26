import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react'
import type { CoverEffect } from '../lib/settings'
import { useStill } from '../lib/useStill'
import { useWindowVisibility } from '../lib/windowVisibility'
import { createPlaybackPulse } from '../player/playbackPulse'
import { playbackSignal } from '../player/playbackSignal'
import { coverPainter, strokeColor } from './coverVisualizerPaint'
import s from './CoverVisualizer.module.css'

interface Props {
  mode: CoverEffect
  trackKey: string
  active: boolean
  palette?: CSSProperties
  children: ReactNode
}

export function CoverVisualizer({ mode, trackKey, active, palette, children }: Props) {
  const ref = useRef<HTMLCanvasElement>(null)
  const art = useRef<HTMLDivElement>(null)
  const still = useStill()
  const visible = useWindowVisibility(st => st.visible)
  const running = active && visible && !still
  useEffect(() => {
    const canvas = ref.current
    const cover = art.current
    if (!canvas || !cover || mode === 'off') return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const style = getComputedStyle(canvas)
    const colors = ['#b993ff', '#81cfff', '#ffb485'].map((fallback, i) =>
      strokeColor(style.getPropertyValue('--art-c' + (i + 1)), fallback))
    const pulse = createPlaybackPulse()
    let frame = 0
    let last = performance.now()
    let atRest = true
    let paint: ReturnType<typeof coverPainter> | undefined
    const tick = (now: number) => {
      const dt = Math.min(64, now - last)
      if (dt >= 30 && paint) {
        last = now
        const sample = playbackSignal(trackKey)
        const state = pulse.advance(sample?.energy ?? 0, sample?.kick ?? 0, dt)
        // A service may have no meter until analysis arrives. Leave the last
        // resting frame in place while polling for real audio.
        const silent = !state.kick && !state.energy
        if (!silent || !atRest) paint(state)
        atRest = silent
      }
      frame = requestAnimationFrame(tick)
    }
    const resize = () => {
      const width = canvas.clientWidth, height = canvas.clientHeight
      if (!width || !height) { paint = undefined; return }
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      canvas.width = Math.round(width * dpr)
      canvas.height = Math.round(height * dpr)
      ctx.setTransform(canvas.width / width, 0, 0, canvas.height / height, canvas.width / 2, canvas.height / 2)
      paint = coverPainter(ctx, mode, width, height, cover.offsetWidth, cover.offsetHeight, colors)
      paint({ energy: 0, kick: 0, phase: 0 })
    }
    const observer = new ResizeObserver(resize)
    observer.observe(canvas)
    if (running) frame = requestAnimationFrame(tick)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [trackKey, mode, running, palette])

  if (mode === 'off') return children
  return (
    <div className={s.field} data-visualizer={mode}>
      <div ref={art} className={s.cover}>{children}</div>
      <canvas ref={ref} aria-hidden="true" data-running={running || undefined} />
    </div>
  )
}
