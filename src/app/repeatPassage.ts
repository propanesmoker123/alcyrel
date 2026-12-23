import { formatTime } from '../lib/format'
import { parseSeekTime } from './timeline'

export interface Passage {
  from: number
  to: number
}

export interface PassageClock {
  time: number
  serial: number
  running: boolean
}

export interface PassageSource {
  playing: boolean
  read: () => PassageClock | null
}

export type PassageStop = 'unavailable' | 'outside' | 'missed'

export const shortest = 1.5

const activePassages = new Map<symbol, string>()

/** Registers/clears an active A–B loop for a player instance so crossfade never interrupts it. */
export function setActivePassage(token: symbol, trackKey: string | null): void {
  if (trackKey) activePassages.set(token, trackKey)
  else activePassages.delete(token)
}

export function hasActivePassage(trackKey?: string): boolean {
  if (!trackKey) return activePassages.size > 0
  for (const key of activePassages.values()) {
    if (key === trackKey) return true
  }
  return false
}
// Leave room for the player to seek without racing its normal end-of-track path.
export const passageLimit = (duration: number) => Number.isFinite(duration)
  ? Math.max(0, Math.floor((duration - 0.5) * 1000) / 1000) : 0

export function passageTime(value: number) {
  if (!Number.isFinite(value)) return '–:––'
  const ms = Math.max(0, Math.round(value * 1000))
  const tail = String(ms % 1000).padStart(3, '0').replace(/0{1,2}$/, '')
  return formatTime(ms / 1000) + ',' + tail
}

export function passagePoint(text: string, duration: number) {
  if (!/^\d/.test(text.trim())) return null
  return parseSeekTime(text, duration, 0)
}

export function validPassage(passage: Passage, duration: number) {
  const { from, to } = passage
  return Number.isFinite(from) && Number.isFinite(to) && from >= 0 &&
    to - from + 1e-8 >= shortest && to <= passageLimit(duration)
}

/** Work in milliseconds so a 1.5 s segment stays valid even when the
 * opposite endpoint was entered manually with sub-second precision. */
export function movePassageEdge(range: Passage, edge: keyof Passage, seconds: number, duration: number): Passage {
  if (!Number.isFinite(seconds) || !validPassage(range, duration)) return range
  const min = edge === 'from' ? 0 : range.from + shortest
  const max = edge === 'from' ? range.to - shortest : passageLimit(duration)
  const value = Math.max(Math.round(min * 1000), Math.min(Math.round(max * 1000), Math.round(seconds * 1000)))
  return { ...range, [edge]: value / 1000 }
}

/** A preset near the end moves both handles rather than making a tiny loop. */
export function passageWindow(position: number, duration: number, span = 12): Passage | null {
  const last = Math.round(passageLimit(duration) * 1000)
  if (last < shortest * 1000 || !Number.isFinite(position) || !Number.isFinite(span) || span < shortest) return null
  const length = Math.min(last, Math.round(span * 1000))
  const from = Math.min(last - length, Math.max(0, Math.round(position * 10) * 100))
  return { from: from / 1000, to: (from + length) / 1000 }
}

/** No hidden player or second audio clock. Sample the existing clock only
 * during an explicitly active loop. Wait for a seek to be reflected before
 * allowing another. A stalled or foreign clock must not cause a seek storm. */
export function followPassage(range: Passage, port: {
  read: () => PassageClock | null
  jump: (seconds: number) => void
  interrupt: (reason: PassageStop) => void
  now?: () => number
}) {
  const now = port.now ?? (() => performance.now())
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let serial: number | null = null
  let lastJump: number | null = null
  let awaiting = true
  let waitStart = now()
  let bufferingSince: number | null = null
  function stop(reason?: PassageStop) {
    if (stopped) return
    stopped = true
    if (timer !== undefined) clearTimeout(timer)
    if (reason) port.interrupt(reason)
  }
  function wait(ms: number) {
    if (!stopped) timer = setTimeout(tick, ms)
  }
  function tick() {
    if (stopped) return
    const clock = port.read()
    if (!clock || !Number.isFinite(clock.time)) return stop('unavailable')
    const { time, running } = clock
    const inside = time >= range.from - 0.04 && time < range.to
    const foreign = serial !== null && serial !== clock.serial
    serial = clock.serial
    if (foreign && !inside) return stop('outside')
    if (!running) {
      // The public play flag can stay set across a short buffering gap.
      bufferingSince ??= now()
      if (now() - bufferingSince >= 30_000) return stop('unavailable')
      waitStart = now()
      return wait(250)
    }
    bufferingSince = null
    if (awaiting) {
      if (!inside) {
        if (now() - waitStart >= 1600) return stop('missed')
        return wait(65)
      }
      awaiting = false
    }
    if (time < range.from - 0.04 || time > range.to + 0.55) return stop('outside')
    const remaining = range.to - time
    // Cap the wake-up at half the remaining music time: on a 2× source
    // this is roughly real time. A few milliseconds avoid spinning at B.
    if (remaining > 0) return wait(Math.max(9, Math.min(500, remaining * 495 + 4)))
    if (lastJump !== null && now() - lastJump < 500) return stop('missed')
    lastJump = waitStart = now()
    awaiting = true
    try { port.jump(range.from) } catch { return stop('missed') }
    const result = port.read()
    if (!result) return stop('unavailable')
    serial = result.serial
    wait(40)
  }
  tick()
  return () => stop()
}
