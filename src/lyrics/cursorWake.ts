import type { AmbientCursor, CursorPreset } from './cursorField'

type Rhythm = {
  spacing: number; life: number; scatter: number; follow: number
  lift: number; gravity: number; drag: number
}

const rhythm = (spacing: number, life: number, scatter: number, follow: number, lift: number, gravity: number, drag: number): Rhythm =>
  ({ spacing, life, scatter, follow, lift, gravity, drag })

const rhythms: Record<CursorPreset, Rhythm> = {
  rain:   rhythm(29,  .96, 17, .08, -29, 135, 2.3),
  petals: rhythm(22, 1.48, 37, .13, -22,  69, 2.15),
}

const TAU = Math.PI * 2
const fr = (v: number) => v - Math.floor(v)
const LIMIT = 34
const ellipse = (ctx: CanvasRenderingContext2D, x: number, y: number, a: number, b = a, tilt = 0) => {
  ctx.beginPath()
  ctx.ellipse(x, y, a, b, tilt, 0, TAU)
}

interface Wake {
  age: number; life: number; x: number; y: number
  vx: number; vy: number; seed: number; angle: number
  size: number; speed: number
}

/** A small, reusable trail of material, not another full-screen canvas.
 * It carries momentum after the cursor has stopped instead of teleporting. */
export class CursorWake {
  private items: Wake[] = Array.from({ length: LIMIT }, () => ({
    age: Infinity, life: 0, x: 0, y: 0, vx: 0, vy: 0, seed: 0, angle: 0, size: 0, speed: 0,
  }))
  private serial = 0
  private next = 0
  private beam: CursorPreset | null = null
  private atX = 0
  private atY = 0
  private initialized = false
  private wait = 0
  active = false

  paint(ctx: CanvasRenderingContext2D, cursor: AmbientCursor, dt: number): boolean {
    const { style, x, y, vx, vy, fresh, strength } = cursor
    if (style !== this.beam) {
      this.beam = style
      this.initialized = false
      for (const p of this.items) p.age = Infinity
    }
    const cfg = rhythms[style]
    this.wait -= dt
    if (fresh && strength > .074) {
      const travel = this.initialized ? Math.hypot(x - this.atX, y - this.atY) : 0
      if (this.wait <= 0 && (!this.initialized || travel >= cfg.spacing)) {
        const multi = style === 'petals'
        const amount = this.initialized && travel > cfg.spacing * 1.4 && multi ? 2 : 1
        const speed = Math.min(1, Math.hypot(vx, vy) / 730)
        for (let i = 0; i < amount; i++) {
          const p = this.items[this.next]!
          this.next = (this.next + 1) % LIMIT
          const seed = fr(++this.serial * .61803398875)
          const angle = seed * TAU
          const puff = cfg.scatter * (.5 + speed * .65)
          p.age = 0; p.life = cfg.life * (.79 + seed * .34); p.seed = seed
          p.angle = angle; p.size = .64 + seed * .75
          p.x = x + Math.cos(angle) * (4 + 9 * speed)
          p.y = y + Math.sin(angle) * (4 + 9 * speed)
          p.vx = vx * cfg.follow + Math.cos(angle) * puff
          p.vy = vy * cfg.follow + Math.sin(angle) * puff + cfg.lift
          p.speed = speed
        }
        this.initialized = true
        this.wait = .032
        this.atX = x; this.atY = y
      }
    } else if (!fresh && strength < .08) this.initialized = false

    ctx.save()
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    let live = false
    const loss = Math.exp(-cfg.drag * dt)
    // Chronological order, including across the ring buffer wrap.
    for (let i = 0; i < LIMIT; i++) {
      const p = this.items[(this.next + i) % LIMIT]!
      if (p.age >= p.life) continue
      p.age += dt
      if (p.age >= p.life) continue
      live = true
      const u = p.age / p.life
      const fade = Math.min(1, u * 13 + .22) * (1 - u) ** 1.55
      p.vx *= loss
      p.vy = (p.vy + cfg.gravity * dt) * loss
      p.x += p.vx * dt
      p.y += p.vy * dt
      const { x: px, y: py, size: s, angle: a } = p
      switch (style) {
        case 'rain': {
          const r = (4 + 32 * u) * s
          ctx.strokeStyle = '#b7eaff'
          ctx.lineWidth = .95
          ctx.globalAlpha = .57 * fade
          ellipse(ctx, px - p.vx * u * .31, py - p.vy * u * .34, r, 2 + r * .22)
          ctx.stroke()
          if (u < .68) {
            ctx.globalAlpha = .51 * fade
            ctx.beginPath()
            for (let n = -1; n <= 1; n++) {
              const x0 = px + n * (4 + u * 19)
              const y0 = py - Math.sin(Math.PI * u / .76) * (10 + s * (8 - n * 2))
              ctx.moveTo(x0, y0)
              ctx.lineTo(x0 + n * (2 + u * 3), y0 + 3 + u * 6)
            }
            ctx.stroke()
          }
          break
        }
        case 'petals': {
          ctx.save(); ctx.translate(px + Math.sin(u * 7 + a) * 8, py)
          ctx.rotate(a + u * 4)
          ctx.scale((.64 + .31 * Math.cos(a + u * 10)) * s, s)
          ctx.fillStyle = '#ffc2d9'
          ctx.globalAlpha = .72 * fade
          ctx.beginPath(); ctx.moveTo(0, 7)
          ctx.bezierCurveTo(-8, -1, -6.5, -8, 0, -4.7)
          ctx.bezierCurveTo(4.2, -8.7, 8, -1, 0, 7); ctx.fill()
          ctx.globalAlpha = .58 * fade
          ctx.strokeStyle = '#fff0ed'; ctx.lineWidth = .85
          ctx.beginPath(); ctx.moveTo(0, -4.5); ctx.quadraticCurveTo(-1.6, 0, 0, 6); ctx.stroke()
          ctx.restore(); break
        }
      }
    }
    ctx.restore()
    this.active = live
    return live
  }
}
