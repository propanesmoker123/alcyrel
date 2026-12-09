import { AudioLines, Orbit, RotateCcw, Shield, ShieldCheck, Sparkles, Waves, X } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import { useWindowVisibility } from '../lib/windowVisibility'
import {
  EQ_BAND_LABELS,
  EQ_PRESETS,
  isEqualizerActive,
  readEqualizerSpectrum,
  sampleResponseCurveDb,
  useEqualizer,
  type EqAnchorRect,
} from '../player/equalizer'
import { usePlayer } from '../player/store'
import { IconButton, Switch } from './controls'
import s from './EqualizerPopover.module.css'
import { IconEqualizer } from './Icons'
import { Slider } from './Slider'

const CURVE_SAMPLES = 112
const SPECTRUM_BARS = 44
const STAGE_PAD_LEFT = 26
const STAGE_PAD_RIGHT = 10
const STAGE_PAD_TOP = 30
const STAGE_PAD_BOTTOM = 27

function buildStageCurveFreqs(w: number): number[] {
  const plotW = Math.max(100, w - STAGE_PAD_LEFT - STAGE_PAD_RIGHT)
  const colW = plotW / 10
  const x0 = STAGE_PAD_LEFT + colW * 0.5
  const out = new Array<number>(CURVE_SAMPLES)
  for (let i = 0; i < CURVE_SAMPLES; i++) {
    const x = STAGE_PAD_LEFT + (i / (CURVE_SAMPLES - 1)) * plotW
    const oct = (x - x0) / colW
    out[i] = 32 * Math.pow(2, oct)
  }
  return out
}

const DEFAULT_CURVE_FREQS = buildStageCurveFreqs(484)

function formatSignedDb(v: number): string {
  const rounded = Math.round(v * 10) / 10
  if (Math.abs(rounded) < 0.05) return '0.0 дБ'
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(1)} дБ`
}

function toRectObj(r: DOMRect): EqAnchorRect {
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
}

export function EqualizerButton({
  size = 32,
  plain,
  className,
}: {
  size?: number
  plain?: boolean
  className?: string
}) {
  const popoverOpen = useEqualizer((eq) => eq.popoverOpen)
  const enabled = useEqualizer((eq) => eq.enabled)
  const presetId = useEqualizer((eq) => eq.presetId)
  const preampDb = useEqualizer((eq) => eq.preampDb)
  const bands = useEqualizer((eq) => eq.bands)
  const bassBoost = useEqualizer((eq) => eq.bassBoost)
  const clarity = useEqualizer((eq) => eq.clarity)
  const stereoWidth = useEqualizer((eq) => eq.stereoWidth)
  const reverb = useEqualizer((eq) => eq.reverb)

  const active = isEqualizerActive({
    enabled,
    presetId,
    preampDb,
    bands,
    bassBoost,
    clarity,
    stereoWidth,
    reverb,
  })

  return (
    <IconButton
      size={size}
      plain={plain}
      active={popoverOpen || active}
      label="Эквалайзер (E)"
      data-eq-trigger="true"
      className={[s.triggerBtn, className].filter(Boolean).join(' ')}
      onClick={(e) => useEqualizer.getState().togglePopover(toRectObj(e.currentTarget.getBoundingClientRect()))}
    >
      <IconEqualizer size={18} />
      {active && <span className={s.triggerDot} aria-hidden="true" />}
    </IconButton>
  )
}

function LiveBarsIndicator({ active }: { active: boolean }) {
  return (
    <span className={s.liveBars} data-playing={active || undefined} aria-hidden="true">
      <span className={s.liveBar} />
      <span className={s.liveBar} />
      <span className={s.liveBar} />
    </span>
  )
}

function MacroCard({
  icon,
  label,
  valueLabel,
  active,
  intensity,
  onReset,
  children,
}: {
  icon: ReactNode
  label: string
  valueLabel: string
  active: boolean
  intensity: number
  onReset: () => void
  children: ReactNode
}) {
  const clamped = Math.max(0, Math.min(1, intensity))
  return (
    <div
      className={s.macroCard}
      data-active={active || undefined}
      style={{ '--macro-lvl': clamped.toFixed(3) } as CSSProperties}
      onDoubleClick={onReset}
      title="Двойной клик — сбросить"
    >
      <div className={s.macroTop}>
        <span className={s.macroLabelWrap}>
          <span className={s.macroIcon} aria-hidden="true">
            {icon}
          </span>
          <span className={s.macroLabel}>{label}</span>
        </span>
        <span className={s.macroVal} data-accent={active || undefined}>
          {valueLabel}
        </span>
      </div>
      {children}
    </div>
  )
}

function BandSlider({
  index,
  value,
  enabled,
  onChange,
}: {
  index: number
  value: number
  enabled: boolean
  onChange(v: number): void
}) {
  const trackRef = useRef<HTMLDivElement>(null)
  const [dragging, setDragging] = useState(false)

  const dbFromPointer = (clientY: number) => {
    const rect = trackRef.current?.getBoundingClientRect()
    if (!rect || rect.height <= 0) return value
    const ratio = Math.min(1, Math.max(0, (rect.bottom - clientY) / rect.height))
    const rawDb = ratio * 24 - 12
    return Math.round(rawDb * 2) / 2
  }

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    setDragging(true)
    onChange(dbFromPointer(e.clientY))
  }

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging) return
    onChange(dbFromPointer(e.clientY))
  }

  const finish = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragging) return
    onChange(dbFromPointer(e.clientY))
    setDragging(false)
  }

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 2 : 0.5
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') {
      e.preventDefault()
      e.stopPropagation()
      onChange(value + step)
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') {
      e.preventDefault()
      e.stopPropagation()
      onChange(value - step)
    } else if (e.key === 'Home' || e.key === '0' || e.key === 'Delete') {
      e.preventDefault()
      e.stopPropagation()
      onChange(0)
    }
  }

  const onWheel = (e: ReactWheelEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.stopPropagation()
    onChange(value + (e.deltaY < 0 ? 0.5 : -0.5))
  }

  const displayVal = enabled ? value : 0
  const norm = ((displayVal + 12) / 24) * 100
  const fillBottom = displayVal >= 0 ? 50 : norm
  const fillHeight = Math.abs(norm - 50)
  const nonZero = enabled && Math.abs(value) >= 0.05

  return (
    <div
      className={s.bandCol}
      data-dragging={dragging || undefined}
      data-modified={nonZero || undefined}
      role="slider"
      tabIndex={0}
      aria-label={`Частота ${EQ_BAND_LABELS[index]} Гц`}
      aria-orientation="vertical"
      aria-valuemin={-12}
      aria-valuemax={12}
      aria-valuenow={value}
      aria-valuetext={formatSignedDb(value)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finish}
      onPointerCancel={() => setDragging(false)}
      onDoubleClick={() => onChange(0)}
      onKeyDown={onKeyDown}
      onWheel={onWheel}
    >
      <span className={s.bandValue} data-visible={dragging || undefined}>
        {value > 0 ? `+${value.toFixed(1)}` : value.toFixed(1)}
      </span>
      <div ref={trackRef} className={s.bandTrackWrap}>
        <div className={s.bandRail}>
          <span className={s.bandZeroTick} aria-hidden="true" />
          <div className={s.bandFill} style={{ bottom: `${fillBottom}%`, height: `${fillHeight}%` }} />
        </div>
        <div className={s.bandThumb} style={{ bottom: `${norm}%` }} />
      </div>
      <span className={s.bandFreq}>{EQ_BAND_LABELS[index]}</span>
    </div>
  )
}

function drawRoundedBar(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const rad = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x, y + h)
  ctx.lineTo(x, y + rad)
  ctx.quadraticCurveTo(x, y, x + rad, y)
  ctx.lineTo(x + w - rad, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad)
  ctx.lineTo(x + w, y + h)
  ctx.closePath()
  ctx.fill()
}

function EqCurveCanvas({
  open,
  enabled,
  bands,
  bassBoost,
  clarity,
}: {
  open: boolean
  enabled: boolean
  bands: readonly number[]
  bassBoost: number
  clarity: number
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const isPlaying = usePlayer((p) => p.isPlaying)
  const visible = useWindowVisibility((w) => w.visible)
  const reduced = useReducedMotion()

  const fftBufRef = useRef<Uint8Array<ArrayBuffer> | null>(null)
  const smoothBarsRef = useRef<Float32Array | null>(null)
  const peakCapsRef = useRef<Float32Array | null>(null)
  const peakVelRef = useRef<Float32Array | null>(null)
  const displayCurveRef = useRef<Float32Array | null>(null)
  const targetCurveRef = useRef<Float32Array>(new Float32Array(CURVE_SAMPLES))
  const freqsWidthRef = useRef(0)
  const freqsRef = useRef<number[]>(DEFAULT_CURVE_FREQS)

  // Update target acoustic curve whenever EQ params change
  useEffect(() => {
    targetCurveRef.current = sampleResponseCurveDb(freqsRef.current, { enabled, bands, bassBoost, clarity })
  }, [enabled, bands, bassBoost, clarity])

  useEffect(() => {
    if (!open || !visible) return
    let raf = 0
    let disposed = false
    let lastTs = typeof performance !== 'undefined' ? performance.now() : 0

    const initW = canvasRef.current?.clientWidth || 484
    if (initW > 0 && Math.abs(initW - freqsWidthRef.current) > 1) {
      freqsWidthRef.current = initW
      freqsRef.current = buildStageCurveFreqs(initW)
    }
    const target = sampleResponseCurveDb(freqsRef.current, { enabled, bands, bassBoost, clarity })
    targetCurveRef.current = target

    if (!displayCurveRef.current) {
      displayCurveRef.current = new Float32Array(target)
    } else if (reduced) {
      displayCurveRef.current.set(target)
    }
    if (!smoothBarsRef.current) smoothBarsRef.current = new Float32Array(SPECTRUM_BARS)
    if (!peakCapsRef.current) peakCapsRef.current = new Float32Array(SPECTRUM_BARS)
    if (!peakVelRef.current) peakVelRef.current = new Float32Array(SPECTRUM_BARS)

    const paintFrame = (now: number) => {
      if (disposed) return
      const dt = Math.min(0.05, Math.max(0.008, (now - lastTs) / 1000))
      lastTs = now

      const canvas = canvasRef.current
      if (!canvas) return
      const w = canvas.clientWidth
      const h = canvas.clientHeight
      if (w <= 0 || h <= 0) return

      if (Math.abs(w - freqsWidthRef.current) > 1) {
        freqsWidthRef.current = w
        freqsRef.current = buildStageCurveFreqs(w)
        targetCurveRef.current = sampleResponseCurveDb(freqsRef.current, { enabled, bands, bassBoost, clarity })
      }

      const dpr = Math.min(2, typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1)
      const pw = Math.round(w * dpr)
      const ph = Math.round(h * dpr)
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw
        canvas.height = ph
      }

      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, w, h)

      const accent =
        (typeof getComputedStyle === 'function' ? getComputedStyle(canvas).color : '') || '#ff375f'

      // Acoustic reference grid aligned 1:1 with the 10 band rails (+12, +6, 0, -6, -12)
      const plotLeft = STAGE_PAD_LEFT
      const plotRight = w - STAGE_PAD_RIGHT
      const plotW = Math.max(80, plotRight - plotLeft)
      const plotH = Math.max(24, h - STAGE_PAD_TOP - STAGE_PAD_BOTTOM)
      const yForDb = (db: number) => {
        const soft = Math.abs(db) <= 11 ? db : Math.sign(db) * (11 + 1.45 * Math.tanh((Math.abs(db) - 11) / 4))
        return STAGE_PAD_TOP + ((12 - soft) / 24) * plotH
      }
      const zeroY = yForDb(0)

      // Subtle dashed +6 / -6 gridlines and crisp 0 dB center line
      for (const dbLine of [6, 0, -6]) {
        const y = Math.round(yForDb(dbLine)) + 0.5
        ctx.save()
        ctx.beginPath()
        if (dbLine !== 0) ctx.setLineDash([2, 4])
        ctx.moveTo(plotLeft, y)
        ctx.lineTo(plotRight, y)
        ctx.strokeStyle = dbLine === 0 ? 'rgba(255, 255, 255, 0.16)' : 'rgba(255, 255, 255, 0.065)'
        ctx.lineWidth = 1
        ctx.stroke()
        ctx.restore()
      }

      // Smoothly morph displayed curve toward target curve (fluid preset transitions!)
      const disp = displayCurveRef.current!
      const tgt = targetCurveRef.current
      const curveAlpha = reduced ? 1 : 1 - Math.exp(-16 * dt)
      let curveSettled = true
      for (let i = 0; i < CURVE_SAMPLES; i++) {
        const diff = (tgt[i] ?? 0) - disp[i]
        if (Math.abs(diff) > 0.025) {
          disp[i] += diff * curveAlpha
          curveSettled = false
        } else {
          disp[i] = tgt[i] ?? 0
        }
      }

      // Live 60fps FFT spectrum with silky smoothing + peak-hold gravity caps
      const smoothBars = smoothBarsRef.current!
      const peakCaps = peakCapsRef.current!
      const peakVel = peakVelRef.current!
      let spectrumActive = false

      if (!reduced) {
        let gotBins = false
        if (isPlaying) {
          if (!fftBufRef.current) fftBufRef.current = new Uint8Array(new ArrayBuffer(512))
          gotBins = readEqualizerSpectrum(fftBufRef.current)
        }
        const bins = fftBufRef.current
        const barSlot = plotW / SPECTRUM_BARS
        const barW = Math.max(2, barSlot - 2.6)
        const riseRate = 1 - Math.exp(-26 * dt)
        const fallRate = 1 - Math.exp(-9.5 * dt)
        const maxBarH = h - 22

        const barGrad = ctx.createLinearGradient(0, h - maxBarH, 0, h)
        if (enabled) {
          barGrad.addColorStop(0, accent)
          barGrad.addColorStop(1, 'rgba(255, 255, 255, 0.02)')
        } else {
          barGrad.addColorStop(0, 'rgba(255, 255, 255, 0.45)')
          barGrad.addColorStop(1, 'rgba(255, 255, 255, 0.02)')
        }

        for (let b = 0; b < SPECTRUM_BARS; b++) {
          let targetMag = 0
          if (gotBins && bins) {
            const f0 = 28 * Math.pow(16500 / 28, b / SPECTRUM_BARS)
            const f1 = 28 * Math.pow(16500 / 28, (b + 1) / SPECTRUM_BARS)
            const i0 = Math.min(bins.length - 1, Math.max(1, Math.floor((f0 / 22050) * bins.length)))
            const i1 = Math.min(bins.length - 1, Math.max(i0, Math.ceil((f1 / 22050) * bins.length)))
            let peakBin = 0
            for (let k = i0; k <= i1; k++) {
              const v = bins[k] ?? 0
              if (v > peakBin) peakBin = v
            }
            const tilt = 0.82 + (b / SPECTRUM_BARS) * 0.28
            targetMag = Math.min(1, Math.pow((peakBin / 255) * tilt, 1.18))
          }

          const cur = smoothBars[b]
          const next = targetMag > cur ? cur + (targetMag - cur) * riseRate : cur + (targetMag - cur) * fallRate
          smoothBars[b] = next < 0.004 ? 0 : next

          if (smoothBars[b] >= peakCaps[b]) {
            peakCaps[b] = smoothBars[b]
            peakVel[b] = 0
          } else {
            peakVel[b] += 1.45 * dt
            peakCaps[b] = Math.max(smoothBars[b], peakCaps[b] - peakVel[b] * dt)
            if (peakCaps[b] < 0.006) peakCaps[b] = 0
          }

          if (smoothBars[b] > 0.004 || peakCaps[b] > 0.006) spectrumActive = true

          const bx = plotLeft + b * barSlot + (barSlot - barW) / 2
          if (smoothBars[b] > 0.008) {
            const bh = Math.max(2, smoothBars[b] * maxBarH)
            ctx.save()
            ctx.fillStyle = barGrad
            ctx.globalAlpha = enabled ? 0.28 : 0.14
            drawRoundedBar(ctx, bx, h - bh, barW, bh, 2.5)
            ctx.restore()
          }

          if (peakCaps[b] > 0.03) {
            const capY = h - Math.max(3, peakCaps[b] * maxBarH) - 2.5
            ctx.save()
            ctx.fillStyle = enabled ? accent : 'rgba(255, 255, 255, 0.5)'
            ctx.globalAlpha = enabled ? 0.52 : 0.22
            ctx.fillRect(bx, capY, barW, 1.8)
            ctx.restore()
          }
        }
      }

      // Build smooth quadratic acoustic response path across the 10-band stage
      const pts: { x: number; y: number }[] = []
      for (let i = 0; i < CURVE_SAMPLES; i++) {
        pts.push({
          x: plotLeft + (i / (CURVE_SAMPLES - 1)) * plotW,
          y: yForDb(disp[i] ?? 0),
        })
      }
      if (pts.length < 2) return

      const traceCurve = () => {
        ctx.beginPath()
        ctx.moveTo(pts[0]!.x, pts[0]!.y)
        for (let i = 1; i < pts.length - 1; i++) {
          const midX = (pts[i]!.x + pts[i + 1]!.x) / 2
          const midY = (pts[i]!.y + pts[i + 1]!.y) / 2
          ctx.quadraticCurveTo(pts[i]!.x, pts[i]!.y, midX, midY)
        }
        ctx.lineTo(pts[pts.length - 1]!.x, pts[pts.length - 1]!.y)
      }

      // Translucent vertical gradient ribbon between curve and 0 dB axis
      if (enabled) {
        traceCurve()
        ctx.lineTo(plotRight, zeroY)
        ctx.lineTo(plotLeft, zeroY)
        ctx.closePath()
        const fillGrad = ctx.createLinearGradient(0, STAGE_PAD_TOP, 0, h - STAGE_PAD_BOTTOM)
        fillGrad.addColorStop(0, accent)
        fillGrad.addColorStop(0.5, 'rgba(255, 255, 255, 0.03)')
        fillGrad.addColorStop(1, accent)
        ctx.save()
        ctx.globalAlpha = 0.22
        ctx.fillStyle = fillGrad
        ctx.fill()
        ctx.restore()
      }

      // Soft acoustic bloom behind the primary curve stroke
      if (enabled) {
        ctx.save()
        traceCurve()
        ctx.strokeStyle = accent
        ctx.lineWidth = 6
        ctx.globalAlpha = 0.2
        ctx.lineCap = 'round'
        ctx.lineJoin = 'round'
        ctx.stroke()
        ctx.restore()
      }

      // Primary crisp EQ response stroke
      ctx.save()
      traceCurve()
      ctx.strokeStyle = enabled ? accent : 'rgba(255, 255, 255, 0.28)'
      ctx.lineWidth = enabled ? 2.25 : 1.35
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      ctx.stroke()
      ctx.restore()

      // Fine specular highlight along the top edge of the active curve
      if (enabled) {
        ctx.save()
        traceCurve()
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)'
        ctx.lineWidth = 0.85
        ctx.stroke()
        ctx.restore()
      }

      if (!reduced && (isPlaying || !curveSettled || spectrumActive)) {
        raf = requestAnimationFrame(paintFrame)
      }
    }

    paintFrame(lastTs)
    return () => {
      disposed = true
      cancelAnimationFrame(raf)
    }
  }, [open, visible, isPlaying, enabled, bands, bassBoost, clarity, reduced])

  return <canvas ref={canvasRef} className={s.canvas} aria-hidden="true" />
}

export function EqualizerPopover() {
  const open = useEqualizer((eq) => eq.popoverOpen)
  const anchorRect = useEqualizer((eq) => eq.anchorRect)
  const enabled = useEqualizer((eq) => eq.enabled)
  const presetId = useEqualizer((eq) => eq.presetId)
  const preampDb = useEqualizer((eq) => eq.preampDb)
  const autoGain = useEqualizer((eq) => eq.autoGain)
  const bands = useEqualizer((eq) => eq.bands)
  const bassBoost = useEqualizer((eq) => eq.bassBoost)
  const clarity = useEqualizer((eq) => eq.clarity)
  const stereoWidth = useEqualizer((eq) => eq.stereoWidth)
  const reverb = useEqualizer((eq) => eq.reverb)
  const eqMode = useEqualizer((eq) => eq.eqMode)
  const isPlaying = usePlayer((p) => p.isPlaying)

  const {
    setEnabled,
    applyPreset,
    setBand,
    setBassBoost,
    setClarity,
    setStereoWidth,
    setReverb,
    setPreampDb,
    setAutoGain,
    resetEqualizer,
    closePopover,
  } = useEqualizer.getState()

  const popRef = useRef<HTMLDivElement>(null)
  const reduced = useReducedMotion()
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null)
  const [resetSpin, setResetSpin] = useState(0)

  const updateCoords = useCallback(() => {
    if (typeof window === 'undefined') return
    const vw = window.innerWidth
    const vh = window.innerHeight
    const pad = 14
    const popW = Math.min(520, vw - pad * 2)
    const popH = popRef.current?.offsetHeight || 528
    const topPad = Math.max(pad, Math.min(48, vh - popH - pad))

    let left = (vw - popW) / 2
    let top = Math.max(topPad, vh - popH - 104)

    if (anchorRect) {
      const centerX = (anchorRect.left + anchorRect.right) / 2
      left = centerX - popW / 2
      const above = anchorRect.top - popH - 12
      const below = anchorRect.bottom + 12
      top = above >= topPad ? above : below + popH <= vh - pad ? below : Math.max(topPad, above)
    }

    left = Math.max(pad, Math.min(vw - popW - pad, left))
    top = Math.max(topPad, Math.min(vh - popH - pad, top))
    setCoords({ left: Math.round(left), top: Math.round(top) })
  }, [anchorRect])

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null)
      return
    }
    updateCoords()
    window.addEventListener('resize', updateCoords)
    const node = popRef.current
    const ro = node && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateCoords) : null
    if (node && ro) ro.observe(node)
    return () => {
      window.removeEventListener('resize', updateCoords)
      ro?.disconnect()
    }
  }, [open, eqMode, presetId, updateCoords])

  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element | null
      if (!target) return
      if (popRef.current?.contains(target)) return
      if (target.closest('[data-eq-trigger]')) return
      closePopover()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        closePopover()
      }
    }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open, closePopover])

  const active = isEqualizerActive({
    enabled,
    presetId,
    preampDb,
    bands,
    bassBoost,
    clarity,
    stereoWidth,
    reverb,
  })

  const activePresetLabel =
    !enabled
      ? 'Выключен'
      : presetId === 'custom'
        ? 'Свой'
        : (EQ_PRESETS.find((p) => p.id === presetId)?.label ?? 'По умолчанию')

  const posStyle: CSSProperties = coords
    ? { left: coords.left, top: coords.top }
    : { left: '50%', bottom: 104, transform: 'translateX(-50%)' }

  const handleReset = () => {
    setResetSpin((c) => c + 1)
    resetEqualizer()
  }

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          ref={popRef}
          key="alcyrel-eq-popover"
          role="dialog"
          aria-label="Эквалайзер"
          className={s.popover}
          data-disabled={!enabled || undefined}
          data-active={active || undefined}
          style={posStyle}
          initial={reduced ? { opacity: 0 } : { opacity: 0, y: 12, scale: 0.965 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={reduced ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.975 }}
          transition={
            reduced
              ? { duration: 0.08 }
              : { duration: 0.22, ease: [0.16, 1, 0.3, 1] }
          }
        >
          <div className={s.ambientGlow} aria-hidden="true" />

          <div className={s.head}>
            <div className={s.headLeft}>
              <h2 className={s.title}>Эквалайзер</h2>
              <span className={s.statusPill} data-active={(enabled && active) || undefined}>
                {enabled && eqMode === 'ready' && <LiveBarsIndicator active={isPlaying && !reduced} />}
                <AnimatePresence mode="wait" initial={false}>
                  <motion.span
                    key={activePresetLabel}
                    className={s.statusText}
                    initial={reduced ? { opacity: 1 } : { opacity: 0, y: 4 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={reduced ? { opacity: 0 } : { opacity: 0, y: -4 }}
                    transition={{ duration: 0.14, ease: [0.16, 1, 0.3, 1] }}
                  >
                    {activePresetLabel}
                  </motion.span>
                </AnimatePresence>
              </span>
            </div>
            <div className={s.headActions}>
              <IconButton size={28} label="Сбросить настройки" onClick={handleReset}>
                <motion.span
                  className={s.resetIconWrap}
                  animate={{ rotate: reduced ? 0 : -resetSpin * 360 }}
                  transition={{ duration: 0.42, ease: [0.16, 1, 0.3, 1] }}
                >
                  <RotateCcw size={15} strokeWidth={2.1} />
                </motion.span>
              </IconButton>
              <Switch checked={enabled} onChange={setEnabled} label="Включить эквалайзер" />
              <IconButton size={28} label="Закрыть эквалайзер" onClick={closePopover}>
                <X size={16} />
              </IconButton>
            </div>
          </div>

          <AnimatePresence initial={false}>
            {eqMode !== 'ready' && (
              <motion.div
                key={`notice-${eqMode}`}
                className={s.noticeBanner}
                role="status"
                initial={reduced ? { opacity: 0 } : { opacity: 0, y: -4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduced ? { opacity: 0 } : { opacity: 0, y: -4 }}
                transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
              >
                {eqMode === 'spotify'
                  ? 'Треки Spotify воспроизводятся напрямую. Эквалайзер работает для VK, YouTube и SoundCloud.'
                  : 'Этот защищённый DRM-трек воспроизводится напрямую без обработки эквалайзером.'}
              </motion.div>
            )}
          </AnimatePresence>

          <div className={s.presetsRow} role="listbox" aria-label="Пресеты эквалайзера">
            {EQ_PRESETS.map((p) => {
              const selected = presetId === p.id
              return (
                <button
                  key={p.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={s.presetPill}
                  data-active={selected || undefined}
                  onClick={() => applyPreset(p.id)}
                >
                  {selected && (
                    <motion.span
                      layoutId={reduced ? undefined : 'eq-preset-active-bg'}
                      className={s.presetActiveBg}
                      transition={{ type: 'spring', stiffness: 460, damping: 34 }}
                      aria-hidden="true"
                    />
                  )}
                  <span className={s.presetLabel}>{p.label}</span>
                </button>
              )
            })}
            <AnimatePresence initial={false}>
              {presetId === 'custom' && (
                <motion.span
                  key="preset-custom"
                  role="option"
                  aria-selected="true"
                  className={s.presetPill}
                  data-active="true"
                  data-custom="true"
                  initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.9 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.9 }}
                  transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
                >
                  <motion.span
                    layoutId={reduced ? undefined : 'eq-preset-active-bg'}
                    className={s.presetActiveBg}
                    transition={{ type: 'spring', stiffness: 460, damping: 34 }}
                    aria-hidden="true"
                  />
                  <span className={s.presetLabel}>Свой</span>
                </motion.span>
              )}
            </AnimatePresence>
          </div>

          <div className={s.macrosGrid}>
            <MacroCard
              icon={<Waves size={13.5} strokeWidth={2.1} />}
              label="Бас"
              valueLabel={bassBoost > 0 ? `+${bassBoost.toFixed(1)} дБ` : '0.0 дБ'}
              active={bassBoost > 0}
              intensity={bassBoost / 12}
              onReset={() => setBassBoost(0)}
            >
              <Slider
                size="sm"
                tone={bassBoost > 0 ? 'accent' : 'light'}
                label="Усиление баса"
                value={bassBoost / 12}
                step={0.5 / 12}
                wheelStep={0.5 / 12}
                valueText={(v) => `+${(v * 12).toFixed(1)} дБ`}
                onChange={(v) => setBassBoost(v * 12)}
                onCommit={(v) => setBassBoost(v * 12)}
              />
            </MacroCard>

            <MacroCard
              icon={<Sparkles size={13.5} strokeWidth={2.1} />}
              label="Чистота"
              valueLabel={formatSignedDb(clarity)}
              active={clarity !== 0}
              intensity={Math.abs(clarity) / 10}
              onReset={() => setClarity(0)}
            >
              <Slider
                size="sm"
                tone={clarity !== 0 ? 'accent' : 'light'}
                label="Чистота и яркость"
                value={(clarity + 6) / 16}
                step={0.5 / 16}
                wheelStep={0.5 / 16}
                valueText={(v) => formatSignedDb(v * 16 - 6)}
                onChange={(v) => setClarity(v * 16 - 6)}
                onCommit={(v) => setClarity(v * 16 - 6)}
              />
            </MacroCard>

            <MacroCard
              icon={<AudioLines size={13.5} strokeWidth={2.1} />}
              label="Стереоширина"
              valueLabel={`${Math.round(stereoWidth)}%`}
              active={stereoWidth !== 100}
              intensity={Math.abs(stereoWidth - 100) / 100}
              onReset={() => setStereoWidth(100)}
            >
              <Slider
                size="sm"
                tone={stereoWidth !== 100 ? 'accent' : 'light'}
                label="Стереоширина"
                value={stereoWidth / 200}
                step={5 / 200}
                wheelStep={5 / 200}
                valueText={(v) => `${Math.round(v * 200)}%`}
                onChange={(v) => setStereoWidth(v * 200)}
                onCommit={(v) => setStereoWidth(v * 200)}
              />
            </MacroCard>

            <MacroCard
              icon={<Orbit size={13.5} strokeWidth={2.1} />}
              label="Пространство"
              valueLabel={`${Math.round(reverb)}%`}
              active={reverb > 0}
              intensity={reverb / 100}
              onReset={() => setReverb(0)}
            >
              <Slider
                size="sm"
                tone={reverb > 0 ? 'accent' : 'light'}
                label="Пространство"
                value={reverb / 100}
                step={0.02}
                wheelStep={0.02}
                valueText={(v) => `${Math.round(v * 100)}%`}
                onChange={(v) => setReverb(v * 100)}
                onCommit={(v) => setReverb(v * 100)}
              />
            </MacroCard>
          </div>

          <div className={s.stage}>
            <div className={s.stageScale} aria-hidden="true">
              <span>+12</span>
              <span>0</span>
              <span>-12</span>
            </div>
            <EqCurveCanvas open={open} enabled={enabled} bands={bands} bassBoost={bassBoost} clarity={clarity} />
            <div className={s.bandsGrid}>
              {bands.map((db, idx) => (
                <BandSlider
                  key={EQ_BAND_LABELS[idx]}
                  index={idx}
                  value={db}
                  enabled={enabled}
                  onChange={(nextDb) => setBand(idx, nextDb)}
                />
              ))}
            </div>
          </div>

          <div className={s.footer}>
            <div className={s.preampWrap} onDoubleClick={() => setPreampDb(0)} title="Двойной клик — сбросить">
              <span className={s.preampLabel}>Усиление</span>
              <div className={s.preampSlider}>
                <Slider
                  size="sm"
                  tone={preampDb !== 0 ? 'accent' : 'light'}
                  label="Предусиление"
                  value={(preampDb + 12) / 24}
                  step={0.5 / 24}
                  wheelStep={0.5 / 24}
                  valueText={(v) => formatSignedDb(v * 24 - 12)}
                  onChange={(v) => setPreampDb(v * 24 - 12)}
                  onCommit={(v) => setPreampDb(v * 24 - 12)}
                />
              </div>
              <span className={s.preampVal} data-accent={preampDb !== 0 || undefined}>
                {formatSignedDb(preampDb)}
              </span>
            </div>

            <button
              type="button"
              className={s.autoGainBtn}
              data-on={autoGain || undefined}
              aria-pressed={autoGain}
              onClick={() => setAutoGain(!autoGain)}
            >
              {autoGain ? <ShieldCheck size={14} strokeWidth={2.2} /> : <Shield size={14} strokeWidth={2} />}
              <span>Защита от перегруза</span>
            </button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
