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

interface RainDrop {
  nx: number
  ny: number
  depth: number
  len: number
  speed: number
  alpha: number
  accented: boolean
}

interface RainRipple {
  nx: number
  ny: number
  life: number
  maxLife: number
  maxR: number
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
  accented: boolean
}

interface MistVeil {
  nx: number
  ny: number
  rx: number
  ry: number
  vx: number
  phase: number
  alpha: number
  warm: boolean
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
): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = size
  c.height = size
  const g = c.getContext('2d')
  if (g) {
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
    if (sparkGlowSprites.size >= 64) sparkGlowSprites.clear()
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
  if (out.length >= 64) out.splice(0, out.length - 48)
  const count = burst.fx === 'haze' ? 3 : burst.variant === 3 ? 6 : 5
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
 * - `ambient`: 5 distinct fullscreen atmosphere presets (`bokeh`, `rain`, `embers`, `stars`, `mist`)
 */
export function ParticlesCanvas({
  enabled,
  playing,
  mode = 'ambient',
  stylePreset = 'bokeh',
  trackKey = null,
  duration = 0,
  burstsRef,
  className,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const visible = useWindowVisibility((x) => x.visible)
  const waveKey = useWaveform((w) => w.key)
  const wavePeaks = useWaveform((w) => w.peaks)
  const waveBeats = useWaveform((w) => w.beats)

  const orbsRef = useRef<BokehOrb[] | null>(null)
  const embersRef = useRef<Ember[] | null>(null)
  const rainRef = useRef<RainDrop[] | null>(null)
  const ripplesRef = useRef<RainRipple[]>([])
  const starsRef = useRef<StarParticle[] | null>(null)
  const mistRef = useRef<MistVeil[] | null>(null)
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
    if (!enabled || !canvas || !visible) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const isSparks = mode === 'sparks'
    let width = Math.max(1, canvas.clientWidth)
    let height = Math.max(1, canvas.clientHeight)
    let dpr = Math.min(window.devicePixelRatio || 1, isSparks ? 2 : 1.5)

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
      rainRef.current ??= Array.from({ length: 82 }, (_, i) => {
        const depth = 0.35 + (i % 5) * 0.16
        return {
          nx: Math.random(),
          ny: Math.random(),
          depth,
          len: 14 + depth * 28,
          speed: 240 + depth * 340,
          alpha: 0.07 + depth * 0.18,
          accented: i % 2 === 0,
        }
      })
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
          accented: i % 3 !== 0,
        }
      })
      mistRef.current ??= Array.from({ length: 8 }, (_, i) => ({
        nx: (i / 8) + (Math.random() - 0.5) * 0.1,
        ny: 0.14 + (i % 4) * 0.23 + (Math.random() - 0.5) * 0.06,
        rx: 210 + (i % 3) * 85,
        ry: 68 + (i % 3) * 28,
        vx: (i % 2 === 0 ? 1 : -1) * (8 + (i % 3) * 4),
        phase: i * 1.24,
        alpha: 0.065 + (i % 3) * 0.024,
        warm: i % 2 === 0,
      }))
    }

    const orbs = orbsRef.current ?? []
    const embers = embersRef.current ?? []
    const rainDrops = rainRef.current ?? []
    const ripples = ripplesRef.current
    const stars = starsRef.current ?? []
    const mistVeils = mistRef.current ?? []
    const sparks = sparksRef.current
    const beatState = beatRef.current
    const accentRgb: [number, number, number] = readAccentRgb(canvas)
    let targetAccentRgb: [number, number, number] = [...accentRgb]
    let rippleCooldown = 0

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
      ])
      const er = Math.min(255, ar + 55)
      const eg = Math.min(255, ag + 55)
      const eb = Math.min(255, ab + 55)
      accentEmberSprite = makeRadialSprite(64, [
        [0, `rgba(${er}, ${eg}, ${eb}, 1)`],
        [0.45, `rgba(${er}, ${eg}, ${eb}, 0.42)`],
        [1, `rgba(${er}, ${eg}, ${eb}, 0)`],
      ])
    }

    let raf = 0
    let last = performance.now()
    let disposed = false

    const scheduleFrame = () => {
      if (disposed || raf) return
      last = performance.now()
      raf = requestAnimationFrame(frame)
    }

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

    const frame = (now: number) => {
      if (disposed) return
      const dtMs = Math.max(1, Math.min(64, now - last))
      const dt = Math.min(0.05, dtMs / 1000)
      last = now
      const t = now * 0.001
      const { playing: live, stylePreset: preset, duration: dur, beats, peaks } = liveRef.current

      if (isSparks) {
        const queue = burstsRef?.current
        if (queue?.length) {
          const liveAccent = readAccentRgb(canvas)
          while (queue.length > 0) {
            const item = queue.shift()
            if (item) spawnWordSparks(sparks, item, liveAccent)
          }
        }
        ctx.clearRect(0, 0, width, height)
        if (sparks.length) drawWordSparks(ctx, sparks, dt)
        if (live || sparks.length > 0) {
          raf = requestAnimationFrame(frame)
        } else {
          raf = 0
        }
        return
      }

      const colorStep = 1 - Math.exp(-dt * 5.2)
      accentRgb[0] += (targetAccentRgb[0] - accentRgb[0]) * colorStep
      accentRgb[1] += (targetAccentRgb[1] - accentRgb[1]) * colorStep
      accentRgb[2] += (targetAccentRgb[2] - accentRgb[2]) * colorStep
      const colorSettling =
        Math.abs(targetAccentRgb[0] - accentRgb[0]) > 0.6 ||
        Math.abs(targetAccentRgb[1] - accentRgb[1]) > 0.6 ||
        Math.abs(targetAccentRgb[2] - accentRgb[2]) > 0.6

      let targetKick = 0
      let targetEnergy = 0
      if (live) {
        const sampled = sampleBeatAt(beats, peaks, dur, Math.max(0, engine.getPlaybackPositionMs()))
        targetEnergy = sampled.energy
        targetKick = sampled.kick < 0.04 ? 0 : Math.min(1, sampled.kick)
      }
      stepBeatEnvelope(beatState, targetKick, targetEnergy, dtMs)
      const beat = beatState
      const settling = beat.kick > 0.002 || beat.energy > 0.002 || colorSettling
      const speedScale = live ? 1 + beat.energy * 0.55 + beat.kick * 1.15 : settling ? 0.25 : 0
      const area = width * height
      const orbScale = Math.min(1.85, Math.max(1, Math.hypot(width, height) / 980))

      ctx.clearRect(0, 0, width, height)

      const ar = Math.round(accentRgb[0])
      const ag = Math.round(accentRgb[1])
      const ab = Math.round(accentRgb[2])
      syncAccentSprites(ar, ag, ab)

      const lr = Math.min(255, Math.round(ar * 0.55 + 236 * 0.45))
      const lg = Math.min(255, Math.round(ag * 0.55 + 232 * 0.45))
      const lb = Math.min(255, Math.round(ab * 0.55 + 244 * 0.45))

      if (preset === 'rain') {
        // Slanted nocturnal rain streaks + soft concentric glass/puddle ripples
        const slant = 0.23
        const rainCount = Math.min(rainDrops.length, Math.max(36, Math.round(area / 16000)))
        ctx.lineCap = 'round'
        for (let i = 0; i < rainCount; i++) {
          const d = rainDrops[i]!
          if (speedScale > 0) {
            const stepPx = d.speed * dt * (0.72 + beat.energy * 0.52 + beat.kick * 0.35)
            d.ny += stepPx / height
            d.nx += (stepPx * slant) / width
          }
          if (d.ny > 1.08 || d.nx > 1.08) {
            d.ny = -0.08 - Math.random() * 0.12
            d.nx = Math.random() * 1.15 - 0.15
          }
          const x = d.nx * width
          const y = d.ny * height
          const len = d.len * (1 + beat.energy * 0.25)
          const alpha = Math.min(0.46, d.alpha * (0.85 + beat.energy * 0.35))
          ctx.strokeStyle = d.accented
            ? `rgba(${lr}, ${lg}, ${lb}, ${alpha.toFixed(3)})`
            : `rgba(205, 218, 238, ${(alpha * 0.85).toFixed(3)})`
          ctx.lineWidth = 0.75 + d.depth * 0.85
          ctx.beginPath()
          ctx.moveTo(x, y)
          ctx.lineTo(x - len * slant, y - len)
          ctx.stroke()
        }

        rippleCooldown -= dt
        if (live && rippleCooldown <= 0 && ripples.length < 9) {
          rippleCooldown = beat.kick > 0.35 ? 0.18 : 0.42 + Math.random() * 0.45
          ripples.push({
            nx: 0.08 + Math.random() * 0.84,
            ny: 0.45 + Math.random() * 0.48,
            life: 0,
            maxLife: 1.35 + Math.random() * 0.75,
            maxR: (22 + Math.random() * 34) * orbScale,
            accented: Math.random() > 0.35,
          })
        }

        for (let i = ripples.length - 1; i >= 0; i--) {
          const rp = ripples[i]!
          if (speedScale > 0) rp.life += dt * (0.85 + beat.kick * 0.4)
          if (rp.life >= rp.maxLife) {
            ripples.splice(i, 1)
            continue
          }
          const u = rp.life / rp.maxLife
          const rad = rp.maxR * (0.18 + 0.82 * (1 - Math.pow(1 - u, 2)))
          const a = (1 - u) * (0.24 + beat.kick * 0.12)
          ctx.strokeStyle = rp.accented
            ? `rgba(${lr}, ${lg}, ${lb}, ${a.toFixed(3)})`
            : `rgba(210, 224, 245, ${(a * 0.8).toFixed(3)})`
          ctx.lineWidth = 1.15
          ctx.beginPath()
          ctx.ellipse(rp.nx * width, rp.ny * height, rad, rad * 0.42, 0, 0, Math.PI * 2)
          ctx.stroke()
        }
      } else if (preset === 'embers') {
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
          if (speedScale > 0) {
            p.ny -= (riseVy * dt * (live ? 1 : 0.25)) / height
            p.nx += (curlVx * dt * (live ? 1 : 0.25)) / width
          }
          if (p.ny < -0.04) {
            p.ny = 1.04
            p.nx = Math.random()
          }
          if (p.nx < -0.04) p.nx = 1.04
          else if (p.nx > 1.04) p.nx = -0.04

          const px = p.nx * width
          const py = p.ny * height
          const flicker = 0.7 + 0.3 * Math.sin(t * 5.2 + p.phase)
          const alpha = Math.max(0, Math.min(0.68, p.alpha * 1.35 * flicker + beat.kick * 0.2))
          const tailScale = 0.085 + beat.kick * 0.09
          ctx.strokeStyle = p.accented
            ? `rgba(${Math.min(255, ar + 48)}, ${Math.min(255, Math.round(ag * 0.8 + 75))}, ${Math.round(ab * 0.65)}, ${(alpha * 0.72).toFixed(3)})`
            : `rgba(253, 214, 156, ${(alpha * 0.68).toFixed(3)})`
          ctx.lineWidth = Math.max(1, p.r * 0.78)
          ctx.beginPath()
          ctx.moveTo(px, py)
          ctx.lineTo(px - curlVx * tailScale, py + riseVy * tailScale)
          ctx.stroke()

          const haloR = p.r * (3.8 + beat.kick * 2.1)
          const sprite = p.accented ? accentEmberSprite : pearlEmberSprite
          if (sprite) {
            ctx.globalAlpha = alpha
            ctx.drawImage(sprite, px - haloR, py - haloR, haloR * 2, haloR * 2)
          }
        }
        ctx.globalAlpha = 1
      } else if (preset === 'stars') {
        // 3-plane deep parallax starlight with 4-point glints and gentle radial beat expansion
        const starCount = Math.min(stars.length, Math.max(40, Math.round(area / 18000)))
        for (let i = 0; i < starCount; i++) {
          const st = stars[i]!
          if (speedScale > 0) {
            const dx = st.nx - 0.5
            const dy = st.ny - 0.5
            const warp = (0.008 + beat.kick * 0.045 + beat.energy * 0.016) * st.depth * dt
            st.nx += dx * warp + Math.sin(t * 0.25 + st.phase) * 0.004 * st.depth * dt
            st.ny += dy * warp - 0.006 * st.depth * dt
            if (st.nx < -0.03 || st.nx > 1.03 || st.ny < -0.03 || st.ny > 1.03) {
              st.nx = 0.15 + Math.random() * 0.7
              st.ny = 0.15 + Math.random() * 0.7
            }
          }
          const sx = st.nx * width
          const sy = st.ny * height
          const tw = 0.42 + 0.58 * (0.5 + 0.5 * Math.sin(t * st.twinkle + st.phase))
          const alpha = Math.min(0.82, (0.14 + st.depth * 0.34) * tw + beat.kick * 0.16 * st.depth)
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
              st.size * (0.78 + beat.kick * 0.32),
              st.spin + t * 0.14,
              st.accented
                ? `rgba(${lr}, ${lg}, ${lb}, ${(alpha * 0.92).toFixed(3)})`
                : `rgba(244, 240, 252, ${(alpha * 0.9).toFixed(3)})`,
            )
          }
        }
        ctx.globalAlpha = 1
      } else if (preset === 'mist') {
        // Silky dot-free aurora & mist ribbons drifting across depth layers
        for (let i = 0; i < mistVeils.length; i++) {
          const v = mistVeils[i]!
          if (speedScale > 0) {
            v.nx += (v.vx * dt * (0.7 + beat.energy * 0.65)) / width
            if (v.nx < -0.35) v.nx = 1.35
            else if (v.nx > 1.35) v.nx = -0.35
          }
          const cx = v.nx * width
          const cy = (v.ny + Math.sin(t * 0.42 + v.phase) * 0.045) * height
          const rx = v.rx * orbScale * (1.15 + beat.energy * 0.22 + beat.kick * 0.14)
          const ry = v.ry * orbScale * (1 + beat.kick * 0.22)
          const sprite = v.warm ? accentOrbSprite : pearlOrbSprite
          if (sprite) {
            ctx.save()
            ctx.translate(cx, cy)
            ctx.rotate(Math.sin(t * 0.28 + v.phase) * 0.16)
            ctx.scale(rx / 64, ry / 64)
            ctx.globalAlpha = Math.min(0.26, v.alpha * (0.88 + 0.22 * Math.sin(t * 0.7 + v.phase)) + beat.kick * 0.055)
            ctx.drawImage(sprite, -64, -64, 128, 128)
            ctx.restore()
          }
        }
        ctx.globalAlpha = 1
      } else {
        // Default `'bokeh'`: soft studio optical bokeh circles + gentle warm dust
        const activeOrbs = Math.min(orbs.length, Math.max(14, Math.round(area / 48000)))
        const activeEmbers = Math.min(embers.length, Math.max(22, Math.round(area / 28000)))

        for (let i = 0; i < activeOrbs; i++) {
          const orb = orbs[i]!
          const radius = orb.r * orbScale * (1 + beat.energy * 0.16 + beat.kick * 0.16)
          if (speedScale > 0) {
            orb.ny += (orb.vy * dt * speedScale) / height
            orb.nx += ((orb.vx + Math.sin(t * 0.55 + orb.phase) * 7) * dt * speedScale) / width
          }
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
        }

        for (let i = 0; i < activeEmbers; i++) {
          const p = embers[i]!
          if (speedScale > 0) {
            p.ny -= (p.vy * 0.78 * dt * speedScale) / height
            p.nx += (Math.sin(t * 1.05 + p.phase) * p.sway * dt * speedScale) / width
          }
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
      }

      if (live || settling) {
        raf = requestAnimationFrame(frame)
      } else {
        beatState.kick = 0
        beatState.energy = 0
        raf = 0
      }
    }

    kickRafRef.current = scheduleFrame

    const resize = () => {
      if (!canvas) return
      width = Math.max(1, canvas.clientWidth)
      height = Math.max(1, canvas.clientHeight)
      dpr = Math.min(window.devicePixelRatio || 1, isSparks ? 2 : 1.5)
      canvas.width = Math.round(width * dpr)
      canvas.height = Math.round(height * dpr)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      scheduleFrame()
    }
    resize()
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null
    ro?.observe(canvas)

    return () => {
      disposed = true
      if (kickRafRef.current === scheduleFrame) kickRafRef.current = null
      if (raf) cancelAnimationFrame(raf)
      mo?.disconnect()
      ro?.disconnect()
    }
  }, [enabled, mode, burstsRef, visible])

  if (!enabled) return null
  return <canvas ref={canvasRef} className={className} aria-hidden="true" />
}
