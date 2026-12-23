import { useLayoutEffect, useRef, useState } from 'react'
import { followPassage, passageLimit, passageWindow, setActivePassage, shortest, validPassage, type Passage, type PassageSource } from './repeatPassage'

interface Options {
  trackKey: string | undefined
  occurrence?: number
  length: number
  pausedAt: number
  source?: PassageSource
  dragging: boolean
  covered?: boolean
  seek: (time: number) => void
}

export function usePassage({ trackKey, occurrence, length, pausedAt, source, dragging, covered = false, seek }: Options) {
  const [active, setActive] = useState<Passage | null>(null)
  const [draft, setDraft] = useState<Passage | null>(null)
  const [interrupted, setInterrupted] = useState(false)
  const live = useRef({ source, seek })
  const token = useRef<symbol | null>(null)
  if (!token.current) token.current = Symbol('passage')
  const enabled = !!trackKey && !!source && passageLimit(length) >= shortest
  const playing = source?.playing ?? false
  const usable = !!active && validPassage(active, length)
  useLayoutEffect(() => { live.current = { source, seek } }, [source, seek])
  useLayoutEffect(() => {
    const id = token.current!
    setActivePassage(id, enabled && usable ? trackKey! : null)
    return () => setActivePassage(id, null)
  }, [enabled, usable, trackKey])
  useLayoutEffect(() => {
    setActive(null)
    setDraft(null)
    setInterrupted(false)
  }, [trackKey, occurrence, enabled])
  useLayoutEffect(() => {
    if (covered) setDraft(null)
  }, [covered])

  // Seeking from the lyrics, the rest of the player or a hardware key while
  // paused must not arm a future jump back into an unrelated part of the song.
  useLayoutEffect(() => {
    if (!active) return
    if (!validPassage(active, length) ||
        (!playing && (pausedAt < active.from - 0.1 || pausedAt >= active.to + 0.1))) setActive(null)
  }, [active, length, pausedAt, playing])
  useLayoutEffect(() => {
    if (!active || !enabled || !playing || dragging || !usable) return
    return followPassage(active, {
      read: () => live.current.source?.read() ?? null,
      jump: seconds => live.current.seek(seconds),
      interrupt: reason => {
        setActive(null)
        setInterrupted(reason !== 'outside')
      },
    })
  }, [active, enabled, usable, playing, dragging])

  const open = () => {
    const clock = source?.read()
    if (!clock || !enabled || dragging || covered) return
    setInterrupted(false)
    setDraft(active ?? passageWindow(clock.time, length))
  }
  const cancel = () => setDraft(null)
  const stop = () => {
    setDraft(null)
    setActive(null)
    setInterrupted(false)
  }
  const apply = (next: Passage) => {
    if (!enabled || dragging || !source?.read() || !validPassage(next, length)) return
    setDraft(null)
    setInterrupted(false)
    // Seeking does not call play(): a listener marking a paused song keeps it paused.
    try {
      seek(next.from)
      setActive(next)
    } catch {
      setActive(null)
      setInterrupted(true)
    }
  }
  const manual = (time: number) => {
    if (active && (time < active.from || time >= active.to)) stop()
    seek(time)
  }
  return { enabled, active, draft, open, cancel, stop, apply, manual, interrupted }
}

export type PassageControl = ReturnType<typeof usePassage>
