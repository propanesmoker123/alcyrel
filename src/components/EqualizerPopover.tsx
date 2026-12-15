import { AudioLines, Orbit, RotateCcw, Shield, ShieldCheck, Sparkles, Waves, X } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { choiceIndex } from '../lib/choiceNavigation'
import { useStill } from '../lib/useStill'
import { cycleDialogFocus } from './useModalFocus'
import { EQ_FFT_SIZE } from '../player/eqGraph'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { useWindowVisibility } from '../lib/windowVisibility'
import {
  DEFAULT_EQ_RATE,
  EQ_BAND_LABELS,
  EQ_FREQUENCIES,
  eqLevels,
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

// The 125 Hz column (and its octaves) is not exactly 128 Hz. Match the plotted axis to the sliders.
function stageHz(position: number) {
  const x = position * EQ_FREQUENCIES.length - 0.5
  const i = Math.min(EQ_FREQUENCIES.length - 2, Math.max(0, Math.floor(x)))
  const base = EQ_FREQUENCIES[i]
  return base * (EQ_FREQUENCIES[i + 1] / base) ** (x - i)
}
const CURVE_HZ = Array.from({ length: CURVE_SAMPLES }, (_, i) => stageHz(i / (CURVE_SAMPLES - 1)))
const BAR_HZ = Array.from({ length: SPECTRUM_BARS + 1 }, (_, i) => stageHz(i / SPECTRUM_BARS))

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
  const eqMode = useEqualizer(eq => eq.eqMode === 'ready' && eq.attached === false ? 'direct' : eq.eqMode)
  const enabled = useEqualizer((eq) => eq.enabled)
  const presetId = useEqualizer((eq) => eq.presetId)
  const preampDb = useEqualizer((eq) => eq.preampDb)
  const bands = useEqualizer((eq) => eq.bands)
  const bassBoost = useEqualizer((eq) => eq.bassBoost)
  const clarity = useEqualizer((eq) => eq.clarity)
  const stereoWidth = useEqualizer((eq) => eq.stereoWidth)
  const reverb = useEqualizer((eq) => eq.reverb)

  const active = eqMode === 'ready' && isEqualizerActive({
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
  const colRef = useRef<HTMLDivElement>(null)
  const rate = useEqualizer(s => s.sampleRate)
  const hz = EQ_FREQUENCIES[index]
  const outOfRange = rate !== null && hz >= rate / 2
  const [dragging, setDragging] = useState(false)

  const dbFromPointer = (clientY: number) => {
    const rect = trackRef.current?.getBoundingClientRect()
    if (!rect || rect.height <= 0) return value
    const ratio = Math.min(1, Math.max(0, (rect.bottom - clientY) / rect.height))
    const rawDb = ratio * 24 - 12
    return Math.round(rawDb * 2) / 2
  }

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (outOfRange || e.button !== 0) return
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
    if (outOfRange) return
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

  useEffect(() => {
    const el = colRef.current
    if (!el || outOfRange) return
    const adjust = (event: WheelEvent) => {
      if (event.ctrlKey || !event.deltaY) return
      event.preventDefault()
      event.stopPropagation()
      const store = useEqualizer.getState()
      store.setBand(index, store.bands[index] + (event.deltaY < 0 ? 0.5 : -0.5))
    }
    el.addEventListener('wheel', adjust, { passive: false })
    return () => el.removeEventListener('wheel', adjust)
  }, [index, outOfRange])

  const displayVal = value
  const norm = ((displayVal + 12) / 24) * 100
  const fillBottom = displayVal >= 0 ? 50 : norm
  const fillHeight = Math.abs(norm - 50)
  const nonZero = enabled && Math.abs(value) >= 0.05

  return (
    <div
      ref={colRef}
      className={s.bandCol}
      aria-disabled={outOfRange || undefined}
      title={outOfRange ? 'Полоса выше рабочей частоты. Настройка сохранена.' : hz + ' Гц · Стрелки ±0,5 дБ · 0 для сброса'}
      data-dragging={dragging || undefined}
      data-modified={nonZero || undefined}
      role="slider"
      tabIndex={outOfRange ? -1 : 0}
      aria-label={`Частота ${hz} Гц`}
      aria-orientation="vertical"
      aria-valuemin={-12}
      aria-valuemax={12}
      aria-valuenow={value}
      aria-valuetext={formatSignedDb(value)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finish}
      onPointerCancel={() => setDragging(false)}
      onDoubleClick={() => !outOfRange && onChange(0)}
      onKeyDown={onKeyDown}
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
  const rate = useEqualizer(s => s.sampleRate) ?? DEFAULT_EQ_RATE
  const available = useEqualizer(s => s.eqMode === 'ready' && s.attached === true && s.sampleRate !== null)
  const isPlaying = usePlayer((p) => p.isPlaying) && available
  const visible = useWindowVisibility((w) => w.visible)
  const reduced = useStill()

  const fftBufRef = useRef<Uint8Array<ArrayBuffer> | null>(null)
  const smoothBarsRef = useRef<Float32Array | null>(null)
  const peakCapsRef = useRef<Float32Array | null>(null)
  const peakVelRef = useRef<Float32Array | null>(null)
  const displayCurveRef = useRef<Float32Array | null>(null)
  useEffect(() => {
    if (!open || !visible) return
    let raf = 0
    let disposed = false
    let lastTs = typeof performance !== 'undefined' ? performance.now() : 0

    const target = sampleResponseCurveDb(CURVE_HZ, { enabled, bands, bassBoost, clarity }, rate)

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
      if (!reduced && now > lastTs && now - lastTs < 30) { raf = requestAnimationFrame(paintFrame); return }
      const dt = Math.min(0.05, Math.max(0.008, (now - lastTs) / 1000))
      lastTs = now

      const canvas = canvasRef.current
      if (!canvas) return
      const w = canvas.clientWidth
      const h = canvas.clientHeight
      if (w <= 0 || h <= 0) return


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
        const plotted = Math.min(12, Math.max(-12, db))
        return STAGE_PAD_TOP + ((12 - plotted) / 24) * plotH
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

      // Smooth the curve between presets without changing the slider scale.
      const disp = displayCurveRef.current!
      const tgt = target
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

      // Log-frequency FFT spectrum with smoothed peak markers.
      const smoothBars = smoothBarsRef.current!
      const peakCaps = peakCapsRef.current!
      const peakVel = peakVelRef.current!
      let spectrumActive = false

      if (!reduced) {
        let gotBins = false
        if (isPlaying) {
          if (!fftBufRef.current) fftBufRef.current = new Uint8Array(new ArrayBuffer(EQ_FFT_SIZE / 2))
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
          if (gotBins && bins && BAR_HZ[b] < rate / 2) {
            const binHz = rate / (2 * bins.length)
            const i0 = Math.min(bins.length - 1, Math.max(1, Math.round(BAR_HZ[b] / binHz)))
            const i1 = Math.min(bins.length - 1, Math.max(i0, Math.round(BAR_HZ[b + 1] / binHz) - 1))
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
        if (CURVE_HZ[i] > rate / 2) break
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
        ctx.lineTo(pts[pts.length - 1].x, zeroY)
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
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      cancelAnimationFrame(raf)
      paintFrame(performance.now())
    })
    if (canvasRef.current) observer?.observe(canvasRef.current)
    return () => {
      observer?.disconnect()
      disposed = true
      cancelAnimationFrame(raf)
    }
  }, [open, visible, isPlaying, enabled, bands, bassBoost, clarity, rate, reduced])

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
  const eqMode = useEqualizer(eq => eq.eqMode === 'ready' && eq.attached === false ? 'direct' : eq.eqMode)
  const rate = useEqualizer(s => s.sampleRate)
  const levels = useMemo(() => eqLevels({ preampDb, bands, bassBoost, clarity, stereoWidth, reverb, autoGain },
    rate ?? DEFAULT_EQ_RATE), [preampDb, bands, bassBoost, clarity, stereoWidth, reverb, autoGain, rate])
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
  const reduced = useStill()
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null)
  const [resetSpin, setResetSpin] = useState(0)

  const updateCoords = useCallback(() => {
    if (typeof window === 'undefined') return
    const vw = window.innerWidth
    const vh = window.innerHeight
    const pad = 14
    const popW = popRef.current?.offsetWidth || Math.min(650, vw - pad * 2)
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
    const pop = popRef.current
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null
    pop?.querySelector<HTMLElement>('[role="option"][tabindex="0"]')?.focus({ preventScroll: true })
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element | null
      if (!target) return
      if (popRef.current?.contains(target)) return
      if (target.closest('[data-eq-trigger]')) return
      closePopover()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return
      if (e.key === 'Tab' && pop) {
        cycleDialogFocus(pop, e)
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        closePopover()
      }
    }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      if (pop?.contains(document.activeElement) && trigger?.isConnected) trigger.focus({ preventScroll: true })
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open, closePopover])

  const active = eqMode === 'ready' && isEqualizerActive({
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
      : eqMode !== 'ready' ? 'Без обработки' : presetId === 'custom'
        ? 'Своя кривая'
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
                  ? 'Треки Spotify воспроизводятся напрямую. Настройки сохранятся для совместимых треков.'
                  : eqMode === 'drm'
                    ? 'Защищённый трек воспроизводится напрямую, без обработки эквалайзером.'
                    : 'Этот источник воспроизводится без обработки. Настройки сохранятся для совместимых треков.'}
              </motion.div>
            )}
          </AnimatePresence>

          <div className={s.presetsRow} role="listbox" aria-label="Пресеты эквалайзера">
            {EQ_PRESETS.map((p, index) => {
              const selected = presetId === p.id
              return (
                <button
                  key={p.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  tabIndex={selected || (presetId === 'custom' && index === 0) ? 0 : -1}
                  onKeyDown={(event) => {
                    const next = event.key === 'ArrowDown' || event.key === 'ArrowUp'
                      ? (index + EQ_PRESETS.length + (event.key === 'ArrowDown' ? 4 : -4)) % EQ_PRESETS.length
                      : choiceIndex(event.key, index, EQ_PRESETS.length)
                    if (next === null) return
                    event.preventDefault()
                    event.stopPropagation()
                    applyPreset(EQ_PRESETS[next].id)
                    event.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus()
                  }}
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
                  <svg className={s.presetMark} viewBox="0 0 38 18" aria-hidden="true">
                    <path d="M1 10H37" stroke="currentColor" opacity=".23" strokeDasharray="2 3" />
                    <polyline points={p.bands.map((v, i) => (1 + i * 4) + ',' + (10 - v)).join(' ')}
                      fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" />
                  </svg>
                  <span className={s.presetLabel}>{p.label}</span>
                </button>
              )
            })}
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
                tone="control"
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
                tone="control"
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
                tone="control"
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
                tone="control"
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

          <div className={s.responseHead}>
            <span>Частоты · Гц</span>
            {rate && eqMode === 'ready' && <span>{(rate / 1000).toLocaleString('ru')} кГц</span>}
            <span className={s.headroom} data-risk={enabled && eqMode === 'ready' && levels.peak > 0.05 && !autoGain || undefined}
              title="Предусиление с учётом защиты. Расчётная кривая показывает фильтры до коррекции уровня.">
              {!enabled || eqMode !== 'ready' ? 'Без обработки' : <>
                {levels.tone > 12 && <span className={s.offScale}>Кривая до {formatSignedDb(levels.tone)} · </span>}
                {levels.peak > 0.05 && !autoGain ? 'Риск перегруза · до ' + formatSignedDb(levels.peak) :
                  (levels.limited ? 'Автоуровень · ' : 'Усиление · ') + formatSignedDb(levels.effective)}
              </>}
            </span>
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
                  tone="control"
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
              title="Автоматически снижает предусиление с учётом кривой, ширины и пространства. Смягчение пиков остаётся и в ручном режиме."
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
