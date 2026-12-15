import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useSettings } from '../lib/settings'
import { resample } from '../player/peaks'
import { useWaveform } from '../player/waveformStore'
import { unit } from './scrub'
import { useWaveGesture, type ScrubProps } from './useWaveGesture'
import { barCount, paintWave, waveShape } from './wavePaint'
import s from './Waveform.module.css'

interface WaveformProps extends ScrubProps {
  buffered: number
  height: number
  label: string
  valueText?: (v: number) => string
  /** Optional, for the expanded player. This does not change the reported play position. */
  previewText?: (v: number, fine: boolean) => string
  markers?: (width: number) => number[]
  /** Noninteractive annotation over the existing waveform. Position stays absolute. */
  segment?: [number, number]
  color?: string
}

function appAccent() {
  if (typeof document === 'undefined') return '#ff375f'
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#ff375f'
  const softened = 'color-mix(in oklab, ' + accent + ' 76%, #faf6fc)'
  return typeof CSS !== 'undefined' && CSS.supports('color', softened) ? softened : accent
}

function useWaveAccent(color?: string) {
  const preferred = useSettings((x) => x.waveColor)
  const fixed = color || (preferred !== 'accent' ? preferred : null)
  const [accent, setAccent] = useState(appAccent)
  useLayoutEffect(() => {
    if (fixed) return
    const update = () => setAccent(appAccent())
    update()
    const observer = new MutationObserver(update)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] })
    return () => observer.disconnect()
  }, [fixed])
  return fixed || accent
}

export function WaveformScrubber(props: WaveformProps) {
  const { trackKey, value, buffered, height, label, valueText, disabled, color, previewText, markers } = props
  const box = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const peaks = useWaveform((w) => (w.key === trackKey ? w.peaks : null))
  const [{ width }, setSize] = useState({ width: 0, dpr: 1 })
  // Some display changes do not emit resize. Recheck on the next player
  // update as well, without starting an animation loop on a paused track.
  const dpr = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1
  const { preview, pointerFocused, handlers } = useWaveGesture(props)
  const shown = unit(preview?.dragging ? preview.value : value)
  const accent = useWaveAccent(color)

  useLayoutEffect(() => {
    const node = box.current
    if (!node) return
    const measure = () => {
      const w = node.clientWidth, scale = window.devicePixelRatio || 1
      setSize(old => old.width === w && old.dpr === scale ? old : { width: w, dpr: scale })
    }
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    // Moving a window to another display can change density without a
    // CSS resize. Re-arm the query at the new scale on each transition.
    const density = window.matchMedia('(resolution: ' + dpr + 'dppx)')
    density.addEventListener('change', measure)
    window.addEventListener('resize', measure)
    window.addEventListener('focus', measure)
    measure()
    return () => {
      observer.disconnect()
      density.removeEventListener('change', measure)
      window.removeEventListener('resize', measure)
      window.removeEventListener('focus', measure)
    }
  }, [dpr])

  const bars = barCount(width)
  const shape = useMemo(() => waveShape(resample(peaks, bars), width, height), [peaks, bars, width, height])
  const ticks = useMemo(() => markers?.(width) ?? [], [markers, width])

  // The head is exact; only redraw the waveform when a bar changes state.
  const played = Math.round(shown * bars)
  const loaded = Math.round(unit(buffered) * bars)
  const hovered = preview ? Math.round(preview.value * bars) : null
  useLayoutEffect(() => {
    if (canvas.current && shape) paintWave(canvas.current, shape, accent, played, loaded, hovered)
  }, [shape, accent, dpr, played, loaded, hovered])

  const bounds = props.segment
  const tip = preview && previewText ? previewText(preview.value, preview.fine) : ''
  const point = (preview?.value ?? shown) * 100 + '%'
  const margin = 'min(50%, calc(11px + ' + (tip.length / 2) + 'ch))'
  return (
    <div
      ref={box}
      className={s.wave}
      style={{ height }}
      data-disabled={disabled || undefined}
      data-pointer-focus={pointerFocused || undefined}
      data-scrubbing={preview?.dragging || undefined}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(shown * 100)}
      aria-valuetext={valueText?.(shown)}
      aria-description="Стрелки — шаг 5 секунд. С Shift — 1 секунда. Page Up и Page Down — 30 секунд. Esc отменяет перетаскивание."
      aria-disabled={disabled || undefined}
      {...handlers}
    >
      <canvas ref={canvas} className={s.canvas} style={{ height }} aria-hidden />
      {previewText && !disabled && (
        <div className={s.overlay} aria-hidden>
          {bounds && <span className={s.segment} data-repeat-band=""
            style={{ left: unit(bounds[0]) * 100 + '%', right: (1 - unit(bounds[1])) * 100 + '%' }} />}
          {ticks.map(tick => <i key={tick} className={s.mark} style={{ left: tick * 100 + '%' }} />)}
          <span className={s.head} data-previewing={!!preview || undefined} style={{ left: point }} />
          {tip && <span className={s.tip} data-seek-preview="" data-fine={preview?.fine || undefined}
            style={{ left: 'clamp(' + margin + ', ' + point + ', calc(100% - ' + margin + '))' }}>{tip}</span>}
        </div>
      )}
    </div>
  )
}
