import { AMBIENT_FRAME_MS, PARTICLE_OPACITY, canvasScale, drawAtmosphere } from './atmospheres'
import { AmbientCursor, isCursorPreset } from './cursorField'
import { CursorWake } from './cursorWake'
import { useLyricsStill } from './useLyricsStill'
import { useSettings } from '../lib/settings'
import { useEffect, useRef, type RefObject } from 'react'
import { parseCssRgb } from '../lib/color'
import { useWindowVisibility } from '../lib/windowVisibility'
import { engine } from '../player/engine'
import { useWaveform } from '../player/waveformStore'
import { sampleBeatAt, stepBeatEnvelope } from './beats'
import type { ConcreteParticleStyle, FxVariant, WordFx } from './effects'

export interface WordBurst {
  x: number
  y: number
  fx: WordFx
  variant: FxVariant
}

export type ParticlesMode = 'ambient' | 'sparks'

interface Props {
  enabled: boolean
  playing: boolean
  mode?: ParticlesMode
  stylePreset?: ConcreteParticleStyle
  trackKey?: string | null
  duration?: number
  burstsRef?: RefObject<WordBurst[]>
  wakeRef?: RefObject<(() => void) | null>
  sampleFrame?: (time: number, pixels: number) => void
  /** Listen on the player, never on the canvas itself. */
  interactive?: boolean
  className?: string
}

interface BokehOrb {
  nx: number
  ny: number
  r: number
  vx: number
  vy: number
  alpha: number
  phase: number
  warm: boolean
}

interface Ember {
  nx: number
  ny: number
  r: number
  vy: number
  sway: number
  alpha: number
  phase: number
  accented: boolean
}

interface StarParticle {
  nx: number
  ny: number
  depth: number
  size: number
  twinkle: number
  phase: number
  spin: number
  fade: number
  accented: boolean
}

interface WordSpark {
  x: number
  y: number
  vx: number
  vy: number
  size: number
  life: number
  maxLife: number
  rgb: readonly [number, number, number]
  kind: 'orb' | 'star' | 'drop' | 'streak'
  gravity: number
  drag: number
  spin: number
}

const FX_RGB: Record<WordFx, readonly [number, number, number]> = {
  impact: [253, 224, 71],
  ballistic: [251, 146, 60],
  tremor: [251, 113, 133],
  fracture: [244, 63, 94],
  glitch: [56, 189, 248],
  lightning: [125, 211, 252],
  gleam: [253, 230, 138],
  ember: [251, 146, 60],
  frost: [186, 230, 253],
  ripple: [147, 197, 253],
  teardrop: [125, 211, 252],
  haze: [203, 213, 225],
  phantom: [196, 181, 253],
  velocity: [165, 180, 252],
  heartbeat: [253, 164, 175],
  intox: [192, 132, 252],
  stutter: [216, 180, 254],
  sustain: [244, 114, 182],
  cadence: [196, 181, 253],
  adlib: [203, 213, 225],
}

const STAR_FX = new Set<WordFx>(['gleam', 'frost', 'impact', 'lightning'])

function blendWithAccent(
  base: readonly [number, number, number],
  accent: readonly [number, number, number],
  mix = 0.45,
): [number, number, number] {
  return [
    Math.round(base[0] * (1 - mix) + accent[0] * mix),
    Math.round(base[1] * (1 - mix) + accent[1] * mix),
    Math.round(base[2] * (1 - mix) + accent[2] * mix),
  ]
}

function readAccentRgb(el: HTMLElement): [number, number, number] {
  const inline = document.documentElement.style.getPropertyValue('--accent').trim()
  const parsed = parseCssRgb(inline || getComputedStyle(el).getPropertyValue('--accent'))
  return parsed ? [parsed.r, parsed.g, parsed.b] : [168, 85, 247]
}

function makeRadialSprite(
  size: number,
  stops: ReadonlyArray<[number, string]>,
  reuse?: HTMLCanvasElement | null,
): HTMLCanvasElement {
  const c = reuse ?? document.createElement('canvas')
  if (c.width !== size) c.width = size
  if (c.height !== size) c.height = size
  const g = c.getContext('2d')
  if (g) {
    if (reuse) g.clearRect(0, 0, size, size)
    const half = size * 0.5
    const grad = g.createRadialGradient(half, half, 0, half, half, half)
    for (const [offset, color] of stops) grad.addColorStop(offset, color)
    g.fillStyle = grad
    g.fillRect(0, 0, size, size)
  }
  return c
}

const sparkGlowSprites = new Map<string, HTMLCanvasElement>()

function getSparkGlowSprite(
  r: number,
  g: number,
  b: number,
  coreAlpha: number,
  midStop: number,
  midAlpha: number,
): HTMLCanvasElement {
  const key = `${r},${g},${b},${coreAlpha},${midStop},${midAlpha}`
  let sprite = sparkGlowSprites.get(key)
  if (!sprite) {
    if (sparkGlowSprites.size >= 64) {
      const oldest = sparkGlowSprites.keys().next().value
      if (oldest) sparkGlowSprites.delete(oldest)
    }
    sprite = makeRadialSprite(64, [
      [0, `rgba(248, 244, 240, ${coreAlpha})`],
      [midStop, `rgba(${r}, ${g}, ${b}, ${midAlpha})`],
      [1, `rgba(${r}, ${g}, ${b}, 0)`],
    ])
    sparkGlowSprites.set(key, sprite)
  }
  return sprite
}

function spawnWordSparks(
  out: WordSpark[],
  burst: WordBurst,
  accent: readonly [number, number, number],
): void {
  const count = burst.fx === 'haze' ? 3 : burst.variant === 3 ? 6 : 5
  if (out.length + count > 64) out.splice(0, out.length + count - 64)
  const baseRgb = FX_RGB[burst.fx] ?? [240, 232, 248]
  const primary = blendWithAccent(baseRgb, accent, 0.24)
  const pearl = blendWithAccent([244, 238, 232], baseRgb, 0.45)
  const isDrop = burst.fx === 'ripple' || burst.fx === 'teardrop'
  const isStreak = burst.fx === 'velocity' || burst.fx === 'fracture' || burst.fx === 'ballistic'
  const isStar = STAR_FX.has(burst.fx)
  const isRise =
    burst.fx === 'ember' ||
    burst.fx === 'haze' ||
    burst.fx === 'phantom' ||
    burst.fx === 'heartbeat' ||
    burst.fx === 'intox'

  for (let i = 0; i < count; i++) {
    const spread = (Math.random() - 0.5) * 48
    const baseAngle = isStreak
      ? (Math.random() - 0.5) * 0.24
      : isDrop
        ? Math.PI * 0.5 + (Math.random() - 0.5) * 0.5
        : isRise
          ? -Math.PI * 0.5 + (Math.random() - 0.5) * 0.9
          : (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.4
    const speed = isStreak ? 38 + Math.random() * 34 : isDrop ? 22 + Math.random() * 18 : 14 + Math.random() * 28
    out.push({
      x: burst.x + spread * 0.45,
      y: burst.y + (Math.random() - 0.5) * 8,
      vx: Math.cos(baseAngle) * speed,
      vy: Math.sin(baseAngle) * speed - (isRise ? 10 : 0),
      size: isStar ? 1.9 + Math.random() * 1.6 : 1.3 + Math.random() * 1.4,
      life: 0,
      maxLife: 0.48 + Math.random() * 0.34,
      rgb: i % 2 === 0 ? primary : pearl,
      kind: isStreak ? 'streak' : isDrop ? 'drop' : isStar ? 'star' : 'orb',
      gravity: isDrop ? 34 : isRise ? -10 : 4,
      drag: isStreak ? 0.94 : isDrop ? 0.985 : 0.955,
      spin: Math.random() * Math.PI,
    })
  }
}

function drawFourPointStar(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  rad: number,
  spin: number,
  fillStyle: string,
): void {
  ctx.save()
  ctx.translate(x, y)
  ctx.rotate(spin)
  ctx.fillStyle = fillStyle
  ctx.beginPath()
  const arm = rad * 1.65
  const waist = rad * 0.3
  ctx.moveTo(0, -arm)
  ctx.lineTo(waist, -waist)
  ctx.lineTo(arm, 0)
  ctx.lineTo(waist, waist)
  ctx.lineTo(0, arm)
  ctx.lineTo(-waist, waist)
  ctx.lineTo(-arm, 0)
  ctx.lineTo(-waist, -waist)
  ctx.closePath()
  ctx.fill()
  ctx.restore()
}

function drawWordSparks(ctx: CanvasRenderingContext2D, sparks: WordSpark[], dt: number): void {
  for (let i = sparks.length - 1; i >= 0; i--) {
    const sp = sparks[i]!
    sp.life += dt
    if (sp.life >= sp.maxLife) {
      sparks.splice(i, 1)
      continue
    }
    const damp = Math.pow(sp.drag, dt * 60)
    sp.vx *= damp
    sp.vy = sp.vy * damp + sp.gravity * dt
    sp.x += sp.vx * dt
    sp.y += sp.vy * dt
    sp.spin += dt * 1.8

    const u = sp.life / sp.maxLife
    const fade = u < 0.2 ? u / 0.2 : Math.pow(1 - (u - 0.2) / 0.8, 1.55)
    const a = Math.max(0, Math.min(0.72, fade * 0.68))
    const [r, g, b] = sp.rgb

    if (sp.kind === 'streak') {
      ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`
      ctx.lineWidth = 1.25
      ctx.lineCap = 'round'
      ctx.beginPath()
      ctx.moveTo(sp.x - 6, sp.y)
      ctx.lineTo(sp.x + 5, sp.y + sp.vy * 0.03)
      ctx.stroke()
    } else if (sp.kind === 'drop') {
      ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`
      ctx.lineWidth = 1.25
      ctx.lineCap = 'round'
      ctx.beginPath()
      ctx.moveTo(sp.x, sp.y - 2.5)
      ctx.lineTo(sp.x + sp.vx * 0.04, sp.y + 3.5)
      ctx.stroke()
    } else if (sp.kind === 'star') {
      const rad = sp.size * (0.72 + 0.38 * (1 - u))
      const glowR = rad * 2.4
      const sprite = getSparkGlowSprite(r, g, b, 0.9, 0.35, 0.62)
      ctx.globalAlpha = a
      ctx.drawImage(sprite, sp.x - glowR, sp.y - glowR, glowR * 2, glowR * 2)
      ctx.globalAlpha = 1
      drawFourPointStar(ctx, sp.x, sp.y, rad, sp.spin, `rgba(248, 242, 236, ${(a * 0.88).toFixed(3)})`)
    } else {
      const rad = sp.size * 2.6
      const sprite = getSparkGlowSprite(r, g, b, 0.78, 0.38, 0.58)
      ctx.globalAlpha = a
      ctx.drawImage(sprite, sp.x - rad, sp.y - rad, rad * 2, rad * 2)
      ctx.globalAlpha = 1
    }
  }
}

/**
 * Multi-physics atmosphere canvas:
 * - `sparks`: word-synced burst particles inside the lyrics column
 * - `ambient`: beat-reactive fullscreen scenes, capped at 30 rendered frames per second
 */
export function ParticlesCanvas({
  enabled,
  playing,
  mode = 'ambient',
  stylePreset = 'bokeh',
  trackKey = null,
  duration = 0,
  burstsRef,
  wakeRef,
  sampleFrame,
  interactive = false,
  className,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const visible = useWindowVisibility((x) => x.visible)
  const still = useLyricsStill()
  const level = useSettings(state => state.lyrics.particleLevel)
  const active = enabled && !still
  const mistSurface = mode === 'ambient' && stylePreset === 'mist'
  const cursorEnabled = mode === 'ambient' && interactive && isCursorPreset(stylePreset)
  const observe = useRef(sampleFrame)
  observe.current = sampleFrame
  const sceneTime = useRef(0)
  const waveKey = useWaveform((w) => w.key)
  const wavePeaks = useWaveform((w) => w.peaks)
  const waveBeats = useWaveform((w) => w.beats)

  const orbsRef = useRef<BokehOrb[] | null>(null)
  const embersRef = useRef<Ember[] | null>(null)
  const starsRef = useRef<StarParticle[] | null>(null)
  const sparksRef = useRef<WordSpark[]>([])
  const beatRef = useRef({ kick: 0, energy: 0 })
  const kickRafRef = useRef<(() => void) | null>(null)

  const liveRef = useRef<{
    playing: boolean
    stylePreset: ConcreteParticleStyle
    duration: number
    beats: Float32Array | null
    peaks: Float32Array | null
  }>({
    playing,
    stylePreset,
    duration,
    beats: waveKey === trackKey ? waveBeats : null,
    peaks: waveKey === trackKey ? wavePeaks : null,
  })
  liveRef.current = {
    playing,
    stylePreset,
    duration,
    beats: waveKey === trackKey ? waveBeats : null,
    peaks: waveKey === trackKey ? wavePeaks : null,
  }

  useEffect(() => {
    kickRafRef.current?.()
  }, [playing, stylePreset])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!active || !canvas || !visible) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const isSparks = mode === 'sparks'
    let width = Math.max(1, canvas.clientWidth)
    let height = Math.max(1, canvas.clientHeight)
    let density = window.devicePixelRatio || 1

    if (!isSparks) {
      orbsRef.current ??= Array.from({ length: 34 }, (_, i) => ({
        nx: Math.random(),
        ny: Math.random(),
        r: 26 + Math.random() * 44,
        vx: (Math.random() - 0.5) * 9,
        vy: -4 - Math.random() * 9,
        alpha: 0.044 + Math.random() * 0.068,
        phase: i * 1.37,
        warm: i % 3 !== 1,
      }))
      embersRef.current ??= Array.from({ length: 68 }, (_, i) => ({
        nx: Math.random(),
        ny: Math.random(),
        r: 1.45 + Math.random() * 2.25,
        vy: 16 + Math.random() * 28,
        sway: 8 + Math.random() * 18,
        alpha: 0.16 + Math.random() * 0.26,
        phase: i * 0.93,
        accented: i % 3 !== 0,
      }))
      starsRef.current ??= Array.from({ length: 86 }, (_, i) => {
        const depth = 0.3 + (i % 4) * 0.23
        return {
          nx: Math.random(),
          ny: Math.random(),
          depth,
          size: 0.9 + depth * 2.1,
          twinkle: 1.1 + (i % 7) * 0.38,
          phase: i * 1.71,
          spin: (i % 4) * (Math.PI / 8),
          fade: 1,
          accented: i % 3 !== 0,
        }
      })
    }

    const orbs = orbsRef.current ?? []
    const embers = embersRef.current ?? []
    const stars = starsRef.current ?? []
    const sparks = sparksRef.current
    const beatState = beatRef.current
    const accentRgb: [number, number, number] = readAccentRgb(canvas)
    let targetAccentRgb: [number, number, number] = [...accentRgb]

    const pearlOrbSprite = isSparks
      ? null
      : makeRadialSprite(128, [
          [0, 'rgba(244, 238, 248, 0.96)'],
          [0.55, 'rgba(232, 226, 244, 0.34)'],
          [1, 'rgba(232, 226, 244, 0)'],
        ])
    const pearlEmberSprite = isSparks
      ? null
      : makeRadialSprite(64, [
          [0, 'rgba(248, 242, 236, 0.96)'],
          [0.45, 'rgba(236, 230, 244, 0.4)'],
          [1, 'rgba(236, 230, 244, 0)'],
        ])
    let accentOrbSprite: HTMLCanvasElement | null = null
    let accentEmberSprite: HTMLCanvasElement | null = null
    let spriteR = -999
    let spriteG = -999
    let spriteB = -999

    const syncAccentSprites = (ar: number, ag: number, ab: number) => {
      if (
        accentOrbSprite &&
        accentEmberSprite &&
        Math.abs(ar - spriteR) < 2 &&
        Math.abs(ag - spriteG) < 2 &&
        Math.abs(ab - spriteB) < 2
      ) {
        return
      }
      spriteR = ar
      spriteG = ag
      spriteB = ab
      accentOrbSprite = makeRadialSprite(128, [
        [0, `rgba(${ar}, ${ag}, ${ab}, 1)`],
        [0.55, `rgba(${ar}, ${ag}, ${ab}, 0.36)`],
        [1, `rgba(${ar}, ${ag}, ${ab}, 0)`],
      ], accentOrbSprite)
      const er = Math.min(255, ar + 55)
      const eg = Math.min(255, ag + 55)
      const eb = Math.min(255, ab + 55)
      accentEmberSprite = makeRadialSprite(64, [
        [0, `rgba(${er}, ${eg}, ${eb}, 1)`],
        [0.45, `rgba(${er}, ${eg}, ${eb}, 0.42)`],
        [1, `rgba(${er}, ${eg}, ${eb}, 0)`],
      ], accentEmberSprite)
    }

    let raf = 0
    let last = performance.now()
    let disposed = false
    let nextDrawAt = 0
    const frameInterval = isSparks ? 1000 / 60 : AMBIENT_FRAME_MS

    // Only the two interactive scenes own pointer listeners or wake-up state.
    const host = cursorEnabled ? canvas.parentElement : null
    const cursor = host ? new AmbientCursor() : null
    const wake = host ? new CursorWake() : null
    let sample: { x: number; y: number; time: number } | null = null

    const scheduleFrame = () => {
      if (disposed || raf) return
      last = performance.now()
      nextDrawAt = last
      raf = requestAnimationFrame(frame)
    }

    const leaveScene = () => { sample = null; cursor?.leave() }
    const moveScene = (e: PointerEvent) => {
      if (e.pointerType === 'touch' || !e.isPrimary || e.buttons) {
        leaveScene()
        return
      }
      const node = e.target
      if (!(node instanceof Element) || node.closest('[role="dialog"]') !== host ||
        node.closest('button, a, input, textarea, select, [role="button"], [role="menu"], [role="slider"], [contenteditable], [data-particle-shield]')) {
        leaveScene()
        return
      }
      // Consume just the freshest input at paint time; 1000 Hz mice should
      // not force a layout read, state render, or physics step per event.
      if (sample) {
        sample.x = e.clientX; sample.y = e.clientY; sample.time = performance.now()
      } else sample = { x: e.clientX, y: e.clientY, time: performance.now() }
      scheduleFrame()
    }
    host?.addEventListener('pointermove', moveScene, { passive: true })
    host?.addEventListener('pointerleave', leaveScene, { passive: true })
    host?.addEventListener('pointerdown', leaveScene, { passive: true, capture: true })
    host?.addEventListener('pointercancel', leaveScene, { passive: true })
    host?.addEventListener('wheel', leaveScene, { passive: true, capture: true })
    if (host) window.addEventListener('blur', leaveScene)

    const mo =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            targetAccentRgb = readAccentRgb(canvas)
            if (isSparks) {
              accentRgb[0] = targetAccentRgb[0]
              accentRgb[1] = targetAccentRgb[1]
              accentRgb[2] = targetAccentRgb[2]
            } else {
              scheduleFrame()
            }
          })
        : null
    mo?.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'data-theme'] })

    let seekSerial = engine.seekSerial
    const frame = (now: number) => {
      if (disposed) return
      if (!isSparks && liveRef.current.playing) observe.current?.(now, width * height * density * density)
      if (now < nextDrawAt - 1) {
        raf = requestAnimationFrame(frame)
        return
      }
      nextDrawAt = Math.max(now + frameInterval * .5, nextDrawAt + frameInterval)
      // A monitor/zoom change can leave the CSS box exactly the same.
      if (density !== (window.devicePixelRatio || 1)) refreshDensity()
      const dtMs = Math.max(1, Math.min(64, now - last))
      const dt = Math.min(0.05, dtMs / 1000)
      last = now
      const { playing: live, stylePreset: preset, duration: dur, beats, peaks } = liveRef.current

      if (isSparks) {
        const queue = burstsRef?.current
        if (seekSerial !== engine.seekSerial) {
          seekSerial = engine.seekSerial
          sparks.length = 0
        }
        if (live && queue?.length) {
          for (const item of queue) spawnWordSparks(sparks, item, accentRgb)
        }
        if (queue) queue.length = 0
        if (!live) sparks.length = 0
        ctx.clearRect(0, 0, width, height)
        if (sparks.length) drawWordSparks(ctx, sparks, dt)
        // Sleep between words; the lyric clock wakes us only when it emits a burst.
        raf = sparks.length ? requestAnimationFrame(frame) : 0
        return
      }

      let field: AmbientCursor | undefined
      if (cursor && isCursorPreset(preset)) {
        const prevForce = cursor.active
        if (sample) {
          const box = canvas.getBoundingClientRect()
          cursor.move(sample.x - box.left, sample.y - box.top, sample.time)
          sample = null
        }
        cursor.step(preset, width, height, dt, now)
        if (prevForce || cursor.strength > 0) field = cursor
      }

      // Ambient motion follows the visible scene clock. Pausing the track
      // lets the beat response decay without stopping or resetting the scene.
      sceneTime.current += dt
      const t = sceneTime.current
      const colorStep = 1 - Math.exp(-dt * 5.2)
      accentRgb[0] += (targetAccentRgb[0] - accentRgb[0]) * colorStep
      accentRgb[1] += (targetAccentRgb[1] - accentRgb[1]) * colorStep
      accentRgb[2] += (targetAccentRgb[2] - accentRgb[2]) * colorStep

      let targetKick = 0
      let targetEnergy = 0
      if (live) {
        const sampled = sampleBeatAt(beats, peaks, dur, Math.max(0, engine.getPlaybackPositionMs()))
        targetEnergy = sampled.energy
        targetKick = sampled.kick < 0.04 ? 0 : Math.min(1, sampled.kick)
      }
      stepBeatEnvelope(beatState, targetKick, targetEnergy, dtMs)
      const beat = beatState
      const speedScale = 1 + beat.energy * 0.42 + beat.kick * .65
      const area = width * height
      const orbScale = Math.min(1.85, Math.max(1, Math.hypot(width, height) / 980))

      ctx.clearRect(0, 0, width, height)

      const ar = Math.round(accentRgb[0])
      const ag = Math.round(accentRgb[1])
      const ab = Math.round(accentRgb[2])
      // These scenes draw their own light. The rest reuse two tiny surfaces as
      // the cover accent glides between colours instead of allocating per frame.
      if (preset !== 'rain' && preset !== 'mist' && preset !== 'snow' && preset !== 'tide' && preset !== 'aurora') {
        syncAccentSprites(ar, ag, ab)
      }

      const lr = Math.min(255, Math.round(ar * 0.55 + 236 * 0.45))
      const lg = Math.min(255, Math.round(ag * 0.55 + 232 * 0.45))
      const lb = Math.min(255, Math.round(ab * 0.55 + 244 * 0.45))

      if (preset === 'embers') {
        // Warm basal heat pockets + swirling turbulent embers with glowing velocity tails
        const heatCount = Math.min(14, orbs.length)
        for (let i = 0; i < heatCount; i++) {
          const orb = orbs[i]!
          const ox = ((orb.nx + Math.sin(t * 0.32 + orb.phase) * 0.08 + 1) % 1) * width
          const oy = height * (0.72 + (i % 4) * 0.08)
          const radius = orb.r * 1.45 * orbScale * (1 + beat.kick * 0.24)
          const sprite = accentOrbSprite ?? pearlOrbSprite
          if (sprite) {
            ctx.globalAlpha = Math.min(0.24, orb.alpha * 1.45 + beat.kick * 0.08)
            ctx.drawImage(sprite, ox - radius, oy - radius, radius * 2, radius * 2)
          }
        }
        ctx.globalAlpha = 1

        const emberCount = Math.min(embers.length, Math.max(32, Math.round(area / 20000)))
        ctx.lineCap = 'round'
        for (let i = 0; i < emberCount; i++) {
          const p = embers[i]!
          const curlVx = Math.sin(t * 1.55 + p.phase + p.ny * 4.5) * p.sway * (1 + beat.kick * 1.35)
          const riseVy = p.vy * 1.35 * (1 + beat.energy * 0.55 + beat.kick * 1.25)
          p.ny -= riseVy * dt / height
          p.nx += curlVx * dt / width
          if (p.ny < -0.04) {
            p.ny = 1.04
            p.nx = Math.random()
          }
          if (p.nx < -0.04) p.nx = 1.04
          else if (p.nx > 1.04) p.nx = -0.04

          const px = p.nx * width
          const py = p.ny * height
          const flicker = .82 + .18 * Math.sin(t * 2.15 + p.phase)
          const alpha = Math.max(0, Math.min(0.68, p.alpha * 1.35 * flicker + beat.kick * 0.2))
          ctx.globalAlpha = 1
          const tailScale = 0.085 + beat.kick * 0.07
          ctx.strokeStyle = p.accented
            ? `rgba(${Math.min(255, ar + 48)}, ${Math.min(255, Math.round(ag * 0.8 + 75))}, ${Math.round(ab * 0.65)}, ${(alpha * 0.72).toFixed(3)})`
            : `rgba(253, 214, 156, ${(alpha * 0.68).toFixed(3)})`
          ctx.lineWidth = Math.max(1, p.r * 0.78)
          ctx.beginPath()
          ctx.moveTo(px, py)
          ctx.quadraticCurveTo(px - curlVx * tailScale * .8, py + riseVy * tailScale * .45,
            px - curlVx * tailScale, py + riseVy * tailScale)
          ctx.stroke()

          const haloR = p.r * (3.8 + beat.kick * 2.1)
          const sprite = p.accented ? accentEmberSprite : pearlEmberSprite
          if (sprite) {
            ctx.globalAlpha = alpha
            ctx.drawImage(sprite, px - haloR, py - haloR, haloR * 2, haloR * 2)
          }
          ctx.globalAlpha = Math.min(.82, alpha * 1.48)
          ctx.fillStyle = p.accented ? '#ffbf84' : '#ffefba'
          ctx.beginPath()
          ctx.arc(px, py, p.r * .52, 0, Math.PI * 2)
          ctx.fill()
        }
        ctx.globalAlpha = 1
      } else if (preset === 'stars') {
        // 3-plane deep parallax starlight with 4-point glints and gentle radial beat expansion
        const starCount = Math.min(stars.length, Math.max(40, Math.round(area / 18000)))
        for (let i = 0; i < starCount; i++) {
          const st = stars[i]!
          const dx = st.nx - 0.5
          const dy = st.ny - 0.5
          const warp = (0.008 + beat.kick * 0.045 + beat.energy * 0.016) * st.depth * dt
          st.nx += dx * warp + Math.sin(t * 0.25 + st.phase) * 0.004 * st.depth * dt
          st.ny += dy * warp - 0.006 * st.depth * dt
          if (st.nx < -0.03 || st.nx > 1.03 || st.ny < -0.03 || st.ny > 1.03) {
            st.nx = 0.15 + Math.random() * 0.7
            st.ny = 0.15 + Math.random() * 0.7
            st.fade = 0
          } else st.fade = Math.min(1, st.fade + dt * .76)
          const sx = st.nx * width
          const sy = st.ny * height
          const tw = .76 + .24 * Math.sin(t * st.twinkle * .58 + st.phase)
          const alpha = st.fade * Math.min(.82, (.21 + st.depth * .45) * tw + beat.kick * .11 * st.depth)
          const glowR = st.size * (3.2 + beat.kick * 1.6)
          const sprite = st.accented ? accentEmberSprite : pearlEmberSprite
          if (sprite) {
            ctx.globalAlpha = alpha * 0.85
            ctx.drawImage(sprite, sx - glowR, sy - glowR, glowR * 2, glowR * 2)
          }
          ctx.globalAlpha = 1
          if (st.depth > 0.5) {
            drawFourPointStar(
              ctx,
              sx,
              sy,
              st.size * (.98 + beat.kick * .25),
              st.spin + t * 0.14,
              st.accented
                ? `rgba(${lr}, ${lg}, ${lb}, ${(alpha * 0.92).toFixed(3)})`
                : `rgba(244, 240, 252, ${(alpha * 0.9).toFixed(3)})`,
            )
          }
        }
        ctx.globalAlpha = 1
      } else if (preset === 'bokeh') {
        // Default `'bokeh'`: soft studio optical bokeh circles + gentle warm dust
        const activeOrbs = Math.min(orbs.length, Math.max(14, Math.round(area / 48000)))
        const activeEmbers = Math.min(embers.length, Math.max(22, Math.round(area / 28000)))

        for (let i = 0; i < activeOrbs; i++) {
          const orb = orbs[i]!
          const radius = orb.r * orbScale * (1 + beat.energy * 0.16 + beat.kick * 0.16)
          orb.ny += (orb.vy * dt * speedScale) / height
          orb.nx += ((orb.vx + Math.sin(t * 0.55 + orb.phase) * 7) * dt * speedScale) / width
          const padY = (radius * 1.3) / height
          const padX = (radius * 1.1) / width
          if (orb.ny < -padY) {
            orb.ny = 1 + padY
            orb.nx = Math.random()
          }
          if (orb.nx < -padX) orb.nx = 1 + padX
          else if (orb.nx > 1 + padX) orb.nx = -padX

          const ox = orb.nx * width
          const oy = orb.ny * height
          const alpha = Math.max(
            0,
            Math.min(1, orb.alpha * (0.86 + Math.sin(t * 1.1 + orb.phase) * 0.14) + beat.kick * 0.055),
          )
          const sprite = orb.warm ? accentOrbSprite : pearlOrbSprite
          if (sprite) {
            ctx.globalAlpha = alpha
            ctx.drawImage(sprite, ox - radius, oy - radius, radius * 2, radius * 2)
          }
          if (i % 3 === 0) {
            ctx.globalAlpha = alpha * .92
            ctx.lineWidth = 1.5
            ctx.strokeStyle = orb.warm ? '#f9d6ac' : '#dbdbff'
            ctx.beginPath()
            ctx.arc(ox, oy, radius * .71, t * .14 + orb.phase, t * .14 + orb.phase + Math.PI * 1.42)
            ctx.stroke()
          }
        }

        for (let i = 0; i < activeEmbers; i++) {
          const p = embers[i]!
          p.ny -= (p.vy * 0.78 * dt * speedScale) / height
          p.nx += (Math.sin(t * 1.05 + p.phase) * p.sway * dt * speedScale) / width
          const padY = 14 / height
          const padX = 14 / width
          if (p.ny < -padY) {
            p.ny = 1 + padY
            p.nx = Math.random()
          }
          if (p.nx < -padX) p.nx = 1 + padX
          else if (p.nx > 1 + padX) p.nx = -padX

          const px = p.nx * width
          const py = p.ny * height
          const pulse = 0.74 + 0.26 * Math.sin(t * 2.1 + p.phase)
          const alpha = Math.max(0, Math.min(0.44, p.alpha * pulse + beat.kick * 0.12))
          const haloR = p.r * (4.1 + beat.kick * 1.9)
          const sprite = p.accented ? accentEmberSprite : pearlEmberSprite
          if (sprite) {
            ctx.globalAlpha = alpha
            ctx.drawImage(sprite, px - haloR, py - haloR, haloR * 2, haloR * 2)
          }
        }
        ctx.globalAlpha = 1
      } else {
        drawAtmosphere(preset, {
          ctx, width, height, time: t, beat: beat.kick, energy: beat.energy,
          accent: `rgb(${lr}, ${lg}, ${lb})`, pearl: '#e3e7ff', glow: accentEmberSprite, cursor: field,
        })
      }

      if (cursor && wake && isCursorPreset(preset) && (field || wake.active)) wake.paint(ctx, cursor, dt)
      raf = requestAnimationFrame(frame)
    }

    kickRafRef.current = scheduleFrame
    if (isSparks && wakeRef) wakeRef.current = scheduleFrame

    const resize = () => {
      if (!canvas) return
      width = Math.max(1, canvas.clientWidth)
      height = Math.max(1, canvas.clientHeight)
      const scale = canvasScale(width, height, density, isSparks, mistSurface)
      // ResizeObserver also fires once on mount. Never reallocate an identical backing store.
      const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale))
      if (canvas.width !== w) canvas.width = w
      if (canvas.height !== h) canvas.height = h
      ctx.setTransform(w / width, 0, 0, h / height, 0, 0)
      scheduleFrame()
    }
    // Word sparks sleep between bursts. Keep their resolution in sync too.
    const densityQuery = () => window.matchMedia('(resolution: ' + density + 'dppx)')
    let query = densityQuery()
    const refreshDensity = () => {
      if (disposed || density === (window.devicePixelRatio || 1)) return
      query.removeEventListener('change', refreshDensity)
      density = window.devicePixelRatio || 1
      query = densityQuery()
      query.addEventListener('change', refreshDensity)
      resize()
    }
    query.addEventListener('change', refreshDensity)
    window.addEventListener('focus', refreshDensity)
    resize()
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null
    ro?.observe(canvas)

    return () => {
      disposed = true
      if (kickRafRef.current === scheduleFrame) kickRafRef.current = null
      if (wakeRef?.current === scheduleFrame) wakeRef.current = null
      if (isSparks) {
        sparks.length = 0
        if (burstsRef?.current) burstsRef.current.length = 0
      }
      if (raf) cancelAnimationFrame(raf)
      host?.removeEventListener('pointermove', moveScene)
      host?.removeEventListener('pointerleave', leaveScene)
      host?.removeEventListener('pointerdown', leaveScene, true)
      host?.removeEventListener('pointercancel', leaveScene)
      host?.removeEventListener('wheel', leaveScene, true)
      if (host) window.removeEventListener('blur', leaveScene)
      query.removeEventListener('change', refreshDensity)
      window.removeEventListener('focus', refreshDensity)
      mo?.disconnect()
      ro?.disconnect()
      // The backing surface can otherwise survive several tab changes until GPU GC.
      canvas.width = canvas.height = 0
      for (const sprite of [pearlOrbSprite, pearlEmberSprite, accentOrbSprite, accentEmberSprite]) {
        if (sprite) sprite.width = sprite.height = 0
      }
    }
  }, [active, mode, burstsRef, wakeRef, visible, mistSurface, cursorEnabled])

  if (!active) return null
  return <canvas ref={canvasRef} className={className} aria-hidden="true"
    data-atmosphere={mode === 'ambient' ? stylePreset : 'sparks'}
    style={{ opacity: mode === 'ambient' ? PARTICLE_OPACITY[level] : level === 'soft' ? .6 : 1 }} />
}
