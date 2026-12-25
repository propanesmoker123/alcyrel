import { AudioLines, Gauge, Moon, Music2, Orbit, RotateCcw, Shield, ShieldCheck, Sparkles, Waves, X, Zap } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { choiceIndex } from '../lib/choiceNavigation'
import { useStill } from '../lib/useStill'
import { cycleDialogFocus } from './useModalFocus'
import { EQ_FFT_SIZE } from '../player/eqGraph'
import { createSpectrum } from './eqSpectrum'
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
import { useUi } from '../app/ui'
import { useWindowVisibility } from '../lib/windowVisibility'
import {
  activeSpeedPreset,
  clampPlaybackRate,
  computeYtEqDockLayout,
  DEFAULT_EQ_RATE,
  EQ_BAND_LABELS,
  EQ_FREQUENCIES,
  eqLevels,
  EQ_PRESETS,
  isEqualizerActive,
  isYtWebviewEqDocked,
  markEqualizerOutsideDismiss,
  readEqualizerSpectrum,
  sampleResponseCurveDb,
  useEqualizer,
  type EqAnchorRect,
} from '../player/equalizer'
import { usePlayer } from '../player/store'
import { isLocalTrack, serviceOf } from '../vk/models'
import { extractVideoId } from '../youtube/api'
import { useYtLocal } from '../youtube/localStore'
import { useYtStreamMeta } from '../youtube/streamCache'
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

function formatPlaybackRate(rate: number): string {
  return `${rate.toFixed(2)}×`
}

function snapPlaybackRate(sliderValue: number): number {
  return clampPlaybackRate(Math.round((0.5 + sliderValue) * 20) / 20)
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
  const playbackRate = useEqualizer((eq) => eq.playbackRate)
  const preservesPitch = useEqualizer((eq) => eq.preservesPitch)
  const current = usePlayer((p) => p.current)
  const currentService = current && !isLocalTrack(current) ? serviceOf(current) : null
  const speedAllowed = eqMode !== 'spotify' && currentService !== 'spotify' && currentService !== 'youtube'

  const active =
    (eqMode === 'ready' &&
      isEqualizerActive({
        enabled,
        presetId,
        preampDb,
        bands,
        bassBoost,
        clarity,
        stereoWidth,
        reverb,
        ...(speedAllowed ? { playbackRate, preservesPitch } : {}),
      })) ||
    (speedAllowed && (Math.abs(playbackRate - 1) > 0.005 || !preservesPitch))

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
      data-tip="Двойной клик — сбросить"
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
      data-tip={outOfRange ? 'Полоса выше рабочей частоты. Настройка сохранена.' : hz + ' Гц · Стрелки ±0,5 дБ · 0 для сброса'}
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

function traceRoundedBar(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const rad = Math.min(r, w / 2, h / 2)
  ctx.moveTo(x, y + h)
  ctx.lineTo(x, y + rad)
  ctx.quadraticCurveTo(x, y, x + rad, y)
  ctx.lineTo(x + w - rad, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad)
  ctx.lineTo(x + w, y + h)
  ctx.closePath()
}

function paintSpectrum(ctx: CanvasRenderingContext2D, spectrum: ReturnType<typeof createSpectrum>,
  width: number, height: number, enabled: boolean, accent: string, gradient: CanvasGradient) {
  const { bars, peaks } = spectrum
  const slot = Math.max(80, width - STAGE_PAD_RIGHT - STAGE_PAD_LEFT) / bars.length
  const barW = Math.max(2, slot - 2.6)
  const left = STAGE_PAD_LEFT + (slot - barW) / 2
  const maxH = height - 22

  ctx.beginPath()
  for (let i = 0; i < bars.length; i++) {
    if (bars[i] <= 0.008) continue
    const h = Math.max(2, bars[i] * maxH)
    traceRoundedBar(ctx, left + i * slot, height - h, barW, h, 2.5)
  }
  ctx.fillStyle = gradient
  ctx.globalAlpha = enabled ? 0.28 : 0.14
  ctx.fill()

  ctx.fillStyle = enabled ? accent : 'rgba(255, 255, 255, 0.5)'
  ctx.globalAlpha = enabled ? 0.52 : 0.22
  for (let i = 0; i < peaks.length; i++) {
    if (peaks[i] <= 0.03) continue
    ctx.fillRect(left + i * slot, height - Math.max(3, peaks[i] * maxH) - 2.5, barW, 1.8)
  }
}

function paintCurve(ctx: CanvasRenderingContext2D, disp: Float32Array, w: number, h: number,
  enabled: boolean, accent: string, rate: number) {
  ctx.clearRect(0, 0, w, h)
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
  const spectrumRef = useRef<HTMLCanvasElement>(null)
  const spectrum = useMemo(() => createSpectrum(BAR_HZ, rate, EQ_FFT_SIZE / 2), [rate])
  const displayCurveRef = useRef<Float32Array | null>(null)
  const lastFrame = useRef(0)

  useEffect(() => {
    const canvas = canvasRef.current
    const background = spectrumRef.current
    if (!open || !visible || !canvas || !background) return
    const curveCtx = canvas.getContext('2d')
    const barCtx = background.getContext('2d')
    if (!curveCtx || !barCtx) return

    const target = sampleResponseCurveDb(CURVE_HZ, { enabled, bands, bassBoost, clarity }, rate)
    const display = displayCurveRef.current ??= new Float32Array(target)
    let raf = 0
    let dirty = true
    let width: number
    let height: number
    let accent: string
    let gradient: CanvasGradient

    const paintFrame = (now: number) => {
      const dt = Math.min(0.05, Math.max(0, (now - lastFrame.current) / 1000))
      lastFrame.current = now
      // Only the spectrum needs display-rate updates while a preset is stable.
      if (dirty) {
        const alpha = reduced ? 1 : 1 - Math.exp(-16 * dt)
        dirty = false
        for (let i = 0; i < CURVE_SAMPLES; i++) {
          const diff = target[i] - display[i]
          if (!reduced && Math.abs(diff) > 0.025) {
            display[i] += diff * alpha
            dirty = true
          } else {
            display[i] = target[i]
          }
        }
        paintCurve(curveCtx, display, width, height, enabled, accent, rate)
      }

      barCtx.clearRect(0, 0, width, height)
      if (reduced) return
      const active = spectrum.advance(isPlaying && readEqualizerSpectrum(spectrum.bins), dt)
      if (active) paintSpectrum(barCtx, spectrum, width, height, enabled, accent, gradient)
      if (isPlaying || dirty || active) raf = requestAnimationFrame(paintFrame)
    }

    const layout = () => {
      cancelAnimationFrame(raf)
      width = canvas.clientWidth
      height = canvas.clientHeight
      if (width <= 0 || height <= 0) return
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      for (const layer of [canvas, background]) {
        const pw = Math.round(width * dpr)
        const ph = Math.round(height * dpr)
        if (layer.width !== pw || layer.height !== ph) {
          layer.width = pw
          layer.height = ph
        }
      }
      curveCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
      barCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
      accent = getComputedStyle(canvas).color || '#ff375f'
      gradient = barCtx.createLinearGradient(0, 22, 0, height)
      gradient.addColorStop(0, enabled ? accent : 'rgba(255, 255, 255, 0.45)')
      gradient.addColorStop(1, 'rgba(255, 255, 255, 0.02)')
      dirty = true
      paintFrame(performance.now())
    }

    layout()
    const size = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(layout) : null
    size?.observe(canvas)
    const theme = typeof MutationObserver !== 'undefined' ? new MutationObserver(layout) : null
    theme?.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] })
    return () => {
      size?.disconnect()
      theme?.disconnect()
      cancelAnimationFrame(raf)
    }
  }, [open, visible, isPlaying, enabled, bands, bassBoost, clarity, rate, reduced, spectrum])

  return <>
    <canvas ref={spectrumRef} className={s.canvas} aria-hidden="true" />
    <canvas ref={canvasRef} className={s.canvas} aria-hidden="true" />
  </>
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
  const playbackRate = useEqualizer((eq) => eq.playbackRate)
  const preservesPitch = useEqualizer((eq) => eq.preservesPitch)
  const eqMode = useEqualizer(eq => eq.eqMode === 'ready' && eq.attached === false ? 'direct' : eq.eqMode)
  const rate = useEqualizer(s => s.sampleRate)
  const levels = useMemo(() => eqLevels({ preampDb, bands, bassBoost, clarity, stereoWidth, reverb, autoGain },
    rate ?? DEFAULT_EQ_RATE), [preampDb, bands, bassBoost, clarity, stereoWidth, reverb, autoGain, rate])
  const current = usePlayer((p) => p.current)
  const isPlaying = usePlayer((p) => p.isPlaying)
  const isLoading = usePlayer((p) => p.isLoading)
  const nowPlaying = useUi((u) => u.nowPlaying)
  const audioOnly = useYtLocal((y) => y.audioOnly)
  const ytVideoId = current && serviceOf(current) === 'youtube' ? extractVideoId(current) : null
  const ytMeta = useYtStreamMeta((st) => (ytVideoId ? st.byVideoId[ytVideoId] : undefined))
  const directYtWebview = Boolean(
    current?.url?.startsWith('yt-webview:') || ytMeta?.audioUrl?.startsWith('yt-webview:'),
  )
  const wasYtWebviewRef = useRef(directYtWebview)
  if (directYtWebview) {
    wasYtWebviewRef.current = true
  } else if (!isLoading || ytMeta?.videoUrl || (current?.url && !current.url.startsWith('yt-webview:'))) {
    wasYtWebviewRef.current = false
  }
  const ytEqDocked = isYtWebviewEqDocked({
    eqOpen: open,
    nowPlaying,
    audioOnly,
    currentService: current ? serviceOf(current) : null,
    currentUrl: current?.url,
    metaAudioUrl: ytMeta?.audioUrl,
    wasWebviewFallback: wasYtWebviewRef.current,
    isLoading,
  })
  const wasDockedRef = useRef(ytEqDocked)
  if (open) wasDockedRef.current = ytEqDocked
  const [viewportWidth, setViewportWidth] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 1240))
  const dock = useMemo(() => computeYtEqDockLayout(viewportWidth), [viewportWidth])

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
    setPlaybackRate,
    setPreservesPitch,
    toggleSlowedReverb,
    toggleNightcore,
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
    setViewportWidth(vw)
    const pad = 14
    if (ytEqDocked) {
      const nextDock = computeYtEqDockLayout(vw)
      const popH = popRef.current?.offsetHeight || 540
      const topPad = Math.max(pad, Math.min(48, vh - popH - pad))
      const centeredTop = Math.round((vh - popH) / 2)
      const top = Math.max(topPad, Math.min(vh - popH - pad, centeredTop))
      setCoords({ left: nextDock.panelLeft, top })
      return
    }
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
  }, [anchorRect, ytEqDocked])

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
  }, [open, eqMode, presetId, ytEqDocked, updateCoords])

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
      markEqualizerOutsideDismiss()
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

  const currentService = current && !isLocalTrack(current) ? serviceOf(current) : null
  const speedBlockedReason: 'spotify' | 'youtube' | null =
    eqMode === 'spotify' || currentService === 'spotify'
      ? 'spotify'
      : currentService === 'youtube'
        ? 'youtube'
        : null
  const speedDisabled = speedBlockedReason !== null
  const speedPreset = activeSpeedPreset({ playbackRate, preservesPitch, reverb })
  const speedModified = Math.abs(playbackRate - 1) > 0.005 || !preservesPitch

  const active =
    (eqMode === 'ready' &&
      isEqualizerActive({
        enabled,
        presetId,
        preampDb,
        bands,
        bassBoost,
        clarity,
        stereoWidth,
        reverb,
        ...(!speedDisabled ? { playbackRate, preservesPitch } : {}),
      })) ||
    (!speedDisabled && speedModified)

  const activePresetLabel =
    !enabled
      ? (!speedDisabled && speedModified ? formatPlaybackRate(playbackRate) : 'Выключен')
      : eqMode !== 'ready'
        ? 'Без обработки'
        : !speedDisabled && speedPreset === 'slowed'
          ? 'Slowed + Reverb'
          : !speedDisabled && speedPreset === 'nightcore'
            ? 'Nightcore'
            : presetId === 'custom'
              ? 'Своя кривая'
              : (EQ_PRESETS.find((p) => p.id === presetId)?.label ?? 'По умолчанию')

  const liveDock = ytEqDocked
    ? computeYtEqDockLayout(typeof window !== 'undefined' ? window.innerWidth : viewportWidth)
    : dock

  const posStyle: CSSProperties = ytEqDocked
    ? {
        left: liveDock.panelLeft,
        top:
          coords?.top ??
          (typeof window !== 'undefined' ? Math.max(48, Math.round((window.innerHeight - 540) / 2)) : 64),
        width: liveDock.panelWidth,
      }
    : coords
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
          data-eq-popover="true"
          data-disabled={!enabled || undefined}
          data-active={active || undefined}
          data-docked={ytEqDocked || undefined}
          data-compact={(ytEqDocked && liveDock.compact) || undefined}
          style={posStyle}
          initial={reduced ? { opacity: 0 } : { opacity: 0, y: 12, scale: 0.965 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={
            wasDockedRef.current
              ? { opacity: 0, pointerEvents: 'none', transition: { duration: 0 } }
              : reduced
                ? { opacity: 0, pointerEvents: 'none' }
                : { opacity: 0, y: 8, scale: 0.975, pointerEvents: 'none' }
          }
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
              <span className={s.statusPill} data-active={active || undefined}>
                {((enabled && eqMode === 'ready') || (!speedDisabled && speedModified)) && (
                  <LiveBarsIndicator active={isPlaying && !reduced} />
                )}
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
              data-tip="Предусиление с учётом защиты. Расчётная кривая показывает фильтры до коррекции уровня.">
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

          <div
            className={s.speedBar}
            data-active={(!speedDisabled && speedModified) || undefined}
            data-disabled={speedDisabled || undefined}
          >
            <div className={s.speedHead}>
              <span className={s.speedTitle}>
                <Gauge size={13.5} strokeWidth={2.1} aria-hidden="true" />
                <span>Темп и эффекты</span>
              </span>
              {speedBlockedReason && (
                <span className={s.speedNote}>
                  {speedBlockedReason === 'youtube'
                    ? 'Для YouTube темп задаётся в плеере'
                    : 'Недоступно для Spotify'}
                </span>
              )}
            </div>

            <div className={s.speedControls}>
              <div className={s.speedPresets}>
                <button
                  type="button"
                  className={s.speedPresetPill}
                  data-active={(!speedDisabled && speedPreset === 'slowed') || undefined}
                  aria-pressed={!speedDisabled && speedPreset === 'slowed'}
                  disabled={speedDisabled}
                  data-tip="Замедление 0.85×, пониженный тон и объёмное пространство"
                  onClick={toggleSlowedReverb}
                >
                  <Moon size={12.5} strokeWidth={2.1} aria-hidden="true" />
                  <span>Slowed + Reverb</span>
                  <span className={s.speedPresetRate}>0.85×</span>
                </button>
                <button
                  type="button"
                  className={s.speedPresetPill}
                  data-active={(!speedDisabled && speedPreset === 'nightcore') || undefined}
                  aria-pressed={!speedDisabled && speedPreset === 'nightcore'}
                  disabled={speedDisabled}
                  data-tip="Ускорение 1.25×, повышенный тон и чёткость"
                  onClick={toggleNightcore}
                >
                  <Zap size={12.5} strokeWidth={2.1} aria-hidden="true" />
                  <span>Nightcore</span>
                  <span className={s.speedPresetRate}>1.25×</span>
                </button>
              </div>

              <div className={s.speedSliderRow}>
                <div
                  className={s.speedSliderWrap}
                  onDoubleClick={() => {
                    if (!speedDisabled) setPlaybackRate(1)
                  }}
                  data-tip={speedDisabled ? undefined : 'Двойной клик — сбросить на 1.00×'}
                >
                  <div className={s.speedSlider}>
                    <Slider
                      size="sm"
                      tone="control"
                      label="Скорость воспроизведения"
                      value={playbackRate - 0.5}
                      step={0.05}
                      wheelStep={0.05}
                      disabled={speedDisabled}
                      valueText={(v) => formatPlaybackRate(snapPlaybackRate(v))}
                      onChange={(v) => setPlaybackRate(snapPlaybackRate(v))}
                      onCommit={(v) => setPlaybackRate(snapPlaybackRate(v))}
                    />
                  </div>
                  <span
                    className={s.speedVal}
                    data-accent={(!speedDisabled && Math.abs(playbackRate - 1) > 0.005) || undefined}
                  >
                    {formatPlaybackRate(playbackRate)}
                  </span>
                </div>

                <button
                  type="button"
                  className={s.pitchBtn}
                  data-on={preservesPitch || undefined}
                  aria-pressed={preservesPitch}
                  disabled={speedDisabled}
                  data-tip="Сохранять исходную тональность при изменении скорости"
                  onClick={() => setPreservesPitch(!preservesPitch)}
                >
                  <Music2 size={13} strokeWidth={2.1} aria-hidden="true" />
                  <span>Тон</span>
                </button>
              </div>
            </div>
          </div>

          <div className={s.footer}>
            <div className={s.preampWrap} onDoubleClick={() => setPreampDb(0)} data-tip="Двойной клик — сбросить">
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
              data-tip="Автоматически снижает предусиление с учётом кривой, ширины и пространства. Смягчение пиков остаётся и в ручном режиме."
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
