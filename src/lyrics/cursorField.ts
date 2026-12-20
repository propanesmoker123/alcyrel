import type { ParticleStyle } from '../lib/settings'

export type CursorPreset = Extract<ParticleStyle, 'rain' | 'petals'>

export function isCursorPreset(style: ParticleStyle): style is CursorPreset {
  return style === 'rain' || style === 'petals'
}

type XY = { x: number; y: number }
// Acceleration in CSS pixels/s², independent of DPR and frame rate.
// Both particle systems keep their beat-synced motion under these offsets.
export const CURSOR_PROFILES = {
  rain:   { push: 840, swirl: 65,  lift: 410,  wind: .40, spring: 20, drag: 7.6 },
  petals: { push: 570, swirl: 650, lift: -260, wind: .82, spring: 11, drag: 4.1 },
} satisfies Record<CursorPreset, Record<'push' | 'swirl' | 'lift' | 'wind' | 'spring' | 'drag', number>>

const MAX_SPEED = 1050
const SLOTS = 144
const approach = (rate: number, dt: number) => 1 - Math.exp(-rate * dt)
const clamp = (n: number, bound: number) => Math.min(bound, Math.max(-bound, n))

/** Reuses the same immutable identities every paint. A brief rest lets the
 * wake cool down even if the pointer never leaves a paused scene. */
export class AmbientCursor {
  x = 0
  y = 0
  vx = 0
  vy = 0
  strength = 0
  radius = 150
  fresh = false
  style: CursorPreset = 'rain'
  private input = { x: 0, y: 0, vx: 0, vy: 0, at: -Infinity, inside: false }
  private springs = new Float32Array(SLOTS * 4)
  private scratch: XY = { x: 0, y: 0 }
  private dt = 0
  private damping = 1
  private extent = 1
  private motion = 0

  get active() {
    return this.strength > .004 || this.motion > .19
  }

  move(x: number, y: number, time: number) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(time)) return
    const input = this.input
    const gap = time - input.at
    if (gap < 0 || (gap < 4 && input.inside)) return
    if (!input.inside || gap > 220) {
      input.vx = input.vy = 0
      if (this.strength < .08) { this.x = x; this.y = y }
    } else {
      const dt = Math.max(.009, gap / 1000)
      const rate = approach(22, dt)
      input.vx += (clamp((x - input.x) / dt, MAX_SPEED) - input.vx) * rate
      input.vy += (clamp((y - input.y) / dt, MAX_SPEED) - input.vy) * rate
    }
    input.x = x; input.y = y; input.at = time; input.inside = true
  }

  leave() { this.input.inside = false }

  step(style: CursorPreset, width: number, height: number, dt: number, time: number) {
    if (style !== this.style) {
      this.style = style
      this.springs.fill(0)
    }
    const input = this.input
    this.radius = Math.min(244, Math.max(128, Math.min(width, height) * .335))
    this.dt = Math.min(.05, Math.max(0, dt))
    this.damping = Math.exp(-CURSOR_PROFILES[style].drag * this.dt)
    this.extent = this.radius * .46
    this.motion = 0
    const age = Math.max(0, time - input.at)
    const target = input.inside ? Math.max(0, Math.min(1, (1100 - age) / 650)) : 0
    this.fresh = input.inside && age <= 95
    this.strength += (target - this.strength) * approach(target > this.strength ? 14 : 4.1, this.dt)
    if (!target && this.strength < .004) this.strength = 0
    const focus = approach(19, this.dt)
    this.x += (input.x - this.x) * focus
    this.y += (input.y - this.y) * focus
    const wind = approach(11, this.dt)
    const carry = this.fresh ? 1 : 0
    this.vx += (input.vx * carry - this.vx) * wind
    this.vy += (input.vy * carry - this.vy) * wind
  }

  /** Squared compact falloff, with softness at the centre to avoid a
   * singularity. Write the moved point into scratch; consume it immediately. */
  deflect(index: number, x: number, y: number, depth = 1): XY {
    const k = index * 4
    const data = this.springs
    let ox = data[k]!, oy = data[k + 1]!, vx = data[k + 2]!, vy = data[k + 3]!
    const dt = this.dt
    const rule = CURSOR_PROFILES[this.style]
    let fx = 0, fy = 0
    if (this.strength > 0) {
      const dx = x + ox - this.x
      const dy = y + oy - this.y
      const rr = dx * dx + dy * dy
      const radius = this.radius * (.85 + depth * .15)
      if (rr < radius * radius) {
        const d = Math.sqrt(rr)
        const u = d / radius
        const norm = 1 / Math.max(12, d)
        const excite = .55 + Math.min(.45, (Math.abs(this.vx) + Math.abs(this.vy)) / 1200)
        const force = (1 - u * u) ** 2 * this.strength * depth
        const push = rule.push
        const spin = rule.swirl * (.65 + excite * .35)
        fx = force * ((push * dx - spin * dy) * norm + this.vx * rule.wind)
        fy = force * ((push * dy + spin * dx) * norm + this.vy * rule.wind + rule.lift)
      }
    }
    if (fx || fy || ox || oy || vx || vy) {
      vx = (vx + (fx - rule.spring * ox) * dt) * this.damping
      vy = (vy + (fy - rule.spring * oy) * dt) * this.damping
      ox = clamp(ox + vx * dt, this.extent)
      oy = clamp(oy + vy * dt, this.extent)
      const magnitude = Math.abs(ox) + Math.abs(oy) + (Math.abs(vx) + Math.abs(vy)) * .2
      this.motion = Math.max(magnitude, this.motion)
      if (magnitude < .18) { ox = oy = vx = vy = 0 }
      data[k] = ox; data[k + 1] = oy; data[k + 2] = vx; data[k + 3] = vy
    }
    this.scratch.x = x + ox; this.scratch.y = y + oy
    return this.scratch
  }
}
