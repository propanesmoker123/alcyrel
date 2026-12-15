import { AudioLines, LocateFixed, Minus, Plus, RotateCcw, Timer, Text, X } from 'lucide-react'
import { Fragment, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { ArtworkOnly } from '../app/galleryState'
import { useUi } from '../app/ui'
import { PanelFindBar, PanelFindButton } from '../components/PanelFind'
import { lineKeyTarget } from './lineFind'
import { useLyricFind } from './useLyricFind'
import { artworkPalette, toCss } from '../lib/color'
import { scrollWithin } from '../lib/scrollWithin'
import { KARAOKE_META, useSettings } from '../lib/settings'
import { useWindowVisibility } from '../lib/windowVisibility'
import { engine } from '../player/engine'
import { isEngineAttachedTo, livePlaybackPositionMs, usePlayer } from '../player/store'
import { useWaveform } from '../player/waveformStore'
import type { Lyrics, Track } from '../vk/models'
import s from './AnimatedLyrics.module.css'
import k from './Karaoke.module.css'
import { LyricLine } from './LyricLine'
import { activeKaraokeStyle, hasWordSparks, needsWordPaint, paintWord, sparkForWord, visualWordProgress } from './karaoke'
import { useLyricsStill } from './useLyricsStill'
import { leadWordAt } from './meaning'
import { audioClock, clampShift, formatShift, lyricClock, MAX_SHIFT, providerCues, readShift, saveShift, SHIFT_STEP } from './offset'
import { sampleBeatAt, sampleVocalEnvelopeAt, stepBeatEnvelope } from './beats'
import { analysisFor, type TrackMood } from './effects'
import { ParticlesCanvas, type WordBurst } from './ParticlesCanvas'
import {
  wordProgressAt,
  findActiveLineIndex,
  findInterludeGaps,
  lineSeekSeconds,
  sampleInterlude,
} from './timing'

/** Compensate OS/decoder audio pipeline latency so karaoke wipes hit on real ear arrival. */
const EMPTY_WORDS: ReturnType<typeof providerCues>[number] = []
const AUDIO_LEAD_MS = -155
const SPOTIFY_LEAD_MS = -210

/** Atmospheric 3-tone fallback triads when cover artwork is monochrome or absent. */
const MOOD_TRIPLETS: Record<TrackMood | 'default', [string, string, string]> = {
  energetic: ['#f43f5e', '#a855f7', '#fb923c'],
  intimate: ['#fb7185', '#f59e0b', '#c084fc'],
  nocturnal: ['#818cf8', '#a855f7', '#38bdf8'],
  luminous: ['#fbbf24', '#38bdf8', '#34d399'],
  default: ['var(--accent, #a855f7)', '#818cf8', '#f472b6'],
}

interface Props {
  track: Track
  lyrics: Lyrics
  fromVk?: boolean
  theater?: boolean
  footer?: ReactNode
}

export function AnimatedLyrics({ track, lyrics, fromVk = false, theater = false, footer }: Props) {
  const isPlaying = usePlayer((p) => p.isPlaying)
  const visible = useWindowVisibility((x) => x.visible)
  const sheetOpen = useUi((u) => u.nowPlaying)
  const covered = useContext(ArtworkOnly)
  const activeVisible = visible && sheetOpen && !covered
  const duration = usePlayer((p) => p.duration || track.duration)
  const seek = usePlayer((p) => p.seek)
  const lyricCfg = useSettings((st) => st.lyrics)
  const still = useLyricsStill()
  const karaoke = activeKaraokeStyle(lyricCfg, lyrics.synced, still)
  const semanticOn = !!karaoke && lyricCfg.semantic
  const [reading, setReading] = useState(false)
  const shiftId = (lyrics.source === 'youtube' ? 'cc:' : 'song:') + track.key
  const [shift, setShift] = useState(() => lyrics.synced ? readShift(shiftId) : 0)
  const [shiftOpen, setShiftOpen] = useState(false)
  const [shiftSaved, setShiftSaved] = useState(true)
  const shiftButton = useRef<HTMLButtonElement>(null)
  const changeShift = (raw: number) => {
    const value = clampShift(raw)
    if (value === shift) return
    setShift(value)
    setShiftSaved(saveShift(shiftId, value))
  }
  const closeShift = () => {
    setShiftOpen(false)
    shiftButton.current?.focus()
  }
  const scrollRef = useRef<HTMLDivElement>(null)
  const edgeRef = useRef<HTMLDivElement>(null)
  const wakeSparks = useRef<(() => void) | null>(null)

  const waveKey = useWaveform((w) => w.key)
  const wavePeaks = useWaveform((w) => w.peaks)
  const waveBeats = useWaveform((w) => w.beats)
  const waveVocal = useWaveform((w) => w.vocal)
  const activeBeats = waveKey === track.key ? waveBeats : null
  const activePeaks = waveKey === track.key ? wavePeaks : null
  const activeVocal = waveKey === track.key ? waveVocal : null
  const waveRef = useRef<{ peaks: Float32Array | null; beats: Float32Array | null; vocal: Float32Array | null }>({
    peaks: null,
    beats: null,
    vocal: null,
  })
  waveRef.current = { peaks: activePeaks, beats: activeBeats, vocal: activeVocal }

  const wrapRef = useRef<HTMLDivElement>(null)
  const glowRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const spotlightRef = useRef<HTMLDivElement>(null)
  const spotCacheRef = useRef<{ y: number; h: number }>({ y: -9999, h: -1 })
  const lineRefs = useRef<Map<number, HTMLButtonElement>>(new Map())
  const interludeRefs = useRef<Map<number, HTMLButtonElement>>(new Map())
  const wordRefs = useRef<Map<string, HTMLSpanElement>>(new Map())
  const clockRef = useRef<{ baseMs: number; wallMs: number }>({
    baseMs: usePlayer.getState().position * 1000,
    wallMs: performance.now(),
  })
  const activeIdxRef = useRef<number>(-1)
  const activeInterludeRef = useRef<number | null>(null)
  const prevScrolledIdxRef = useRef<number>(-1)
  const lastSeekWallRef = useRef<number>(0)
  const lastWordIdxRef = useRef<number>(-1)
  const wordPulseRef = useRef<number>(0)
  const linePulseRef = useRef<number>(0)
  const seenSeekSerialRef = useRef<number>(engine.seekSerial)
  const lastSampleMsRef = useRef<number>(-1)
  const seekLockRef = useRef<{
    idx: number
    lineBeginMs: number
    nextBeginMs: number | undefined
    targetMs: number
    startedAt: number
    untilWall: number
    serial: number
  } | null>(null)
  const beatSmoothRef = useRef<{ kick: number; energy: number; vocal: number; lastWall: number }>({
    kick: 0,
    energy: 0,
    vocal: 0,
    lastWall: performance.now(),
  })
  const burstsRef = useRef<WordBurst[]>([])
  const lastBurstWallRef = useRef<number>(0)

  const [activeIndex, setActiveIndex] = useState<number>(-1)
  const [activeInterlude, setActiveInterlude] = useState<number | null>(null)
  const [readerLine, setReaderLine] = useState<number | null>(null)
  const { finder, results, name: matchName, leave: leaveSearch, focusLine } = useLyricFind(
    sheetOpen, lyrics.lines, activeIndex, !lyrics.synced || reading, listRef, scrollRef,
  )
  const browsing = reading || finder.open
  const canJump = lyrics.synced && results.selected !== null && Number.isFinite(lyrics.lines[results.selected]?.begin)
  const firstTimed = useMemo(() => lyrics.lines.findIndex(line => Number.isFinite(line.begin)), [lyrics.lines])
  const cursor = finder.open && canJump ? results.selected
    : reading && readerLine !== null ? readerLine
      : activeIndex >= 0 && Number.isFinite(lyrics.lines[activeIndex]?.begin) ? activeIndex : firstTimed
  useLayoutEffect(() => { if (finder.open) setShiftOpen(false) }, [finder.open])
  const effectsOn = !still && lyricCfg.effects && lyrics.synced
  const wordSyncOn = !still && lyricCfg.wordSync && lyrics.synced
  const frameSync = effectsOn || wordSyncOn
  const lineWords = useMemo(() => lyrics.synced ? providerCues(lyrics.lines) : [], [lyrics.synced, lyrics.lines])
  const activeCues = lineWords[Math.max(0, activeIndex)]
  const wordsActive = wordSyncOn && Boolean(activeCues?.length)
  const grouped = wordsActive && activeCues.some(word => /\s/u.test(word.text))
  const lineWordsRef = useRef(lineWords)
  lineWordsRef.current = lineWords
  const interludeGaps = useMemo(
    () => (lyrics.synced ? findInterludeGaps(lyrics.lines, lineWords) : []),
    [lyrics.synced, lyrics.lines, lineWords],
  )
  const gapByAfterLine = useMemo(() => new Map(interludeGaps.map((g) => [g.afterLine, g])), [interludeGaps])
  const analyzed = useMemo(
    () => (semanticOn ? analysisFor(lyrics.lines) : null),
    [semanticOn, lyrics.lines],
  )
  const analyzedRef = useRef(analyzed)
  analyzedRef.current = analyzed
  // Plain/line-only lyrics and quiet styles cannot emit word bursts. Don't
  // allocate a transparent panel-sized canvas or its observers in those cases.
  const sparkSource = useMemo(() => (karaoke ? hasWordSparks(karaoke) : !!analyzed)
    && lineWords.some(words => words.length > 0), [karaoke, analyzed, lineWords])
  const particlesOnRef = useRef(lyricCfg.particles)
  particlesOnRef.current = lyricCfg.particles
  const syncNowRef = useRef<((nowMs: number, wallNow: number) => void) | null>(null)

  // Reset per-track and per-lyrics-replacement indices cleanly
  useEffect(() => {
    const prevIdx = activeIdxRef.current
    if (prevIdx >= 0) {
      const prevLineEl = lineRefs.current.get(prevIdx)
      if (prevLineEl) {
        prevLineEl.style.removeProperty('--beat')
        prevLineEl.style.removeProperty('--energy')
        prevLineEl.style.removeProperty('--vocal')
      }
      for (const [k, el] of wordRefs.current) {
        if (!k.startsWith(`${prevIdx}:`)) continue
        paintWord(el, 0, false, false)
      }
    }
    if (activeInterludeRef.current !== null) {
      const prevIntEl = interludeRefs.current.get(activeInterludeRef.current)
      if (prevIntEl) {
        delete prevIntEl.dataset.active
        prevIntEl.style.removeProperty('--beat')
      }
    }
    activeIdxRef.current = -1
    activeInterludeRef.current = null
    lastWordIdxRef.current = -1
    wordPulseRef.current = 0
    linePulseRef.current = 0
    seenSeekSerialRef.current = engine.seekSerial
    prevScrolledIdxRef.current = -1
    lastSeekWallRef.current = 0
    lastSampleMsRef.current = -1
    seekLockRef.current = null
    burstsRef.current.length = 0
    beatSmoothRef.current = { kick: 0, energy: 0, vocal: 0, lastWall: performance.now() }
    setReading(false)
    setReaderLine(null)
    setActiveIndex(-1)
    setActiveInterlude(null)
  }, [track.key, lyrics])

  // A nudge is an intentional discontinuity, not decoder jitter. Preserve reading mode.
  useEffect(() => {
    lastSampleMsRef.current = -1
    seekLockRef.current = null
    burstsRef.current.length = 0
  }, [shift])

  // Sync clock ref directly from player store without subscribing the React tree to 4Hz position ticks
  useEffect(() => {
    let disposed = false
    const syncFromPos = (posSec: number, playingNow: boolean) => {
      const baseMs = posSec * 1000
      const now = performance.now()
      clockRef.current = { baseMs, wallMs: now }
      if (activeVisible && lyrics.synced && (!playingNow || !frameSync)) {
        const leadMs = playingNow ? (engine.isRemoteClock ? SPOTIFY_LEAD_MS : AUDIO_LEAD_MS) : 0
        // Zustand publishes the requested position just before engine.seek updates its
        // serial. While paused there is no animation frame to correct a stale read.
        queueMicrotask(() => {
          if (disposed || clockRef.current.wallMs !== now || usePlayer.getState().current?.key !== track.key) return
          const position = playingNow ? livePlaybackPositionMs(track.key) : baseMs
          syncNowRef.current?.(position + leadMs, performance.now())
        })
      }
    }
    const cur = usePlayer.getState()
    syncFromPos(cur.position, isPlaying)
    const unsubscribe = usePlayer.subscribe((state, prev) => {
      if (state.position !== prev.position) syncFromPos(state.position, state.isPlaying)
    })
    return () => { disposed = true; unsubscribe() }
  }, [track.key, isPlaying, frameSync, activeVisible, lyrics.synced])

  useEffect(() => {
    let lastBeatTarget: HTMLElement | null = null
    let lastBeatStr = ''
    let lastEnergyStr = ''
    let lastVocalStr = ''
    let lastAmbientAt = -Infinity

    const clearBeatTarget = () => {
      if (lastBeatTarget) {
        lastBeatTarget.style.removeProperty('--beat')
        lastBeatTarget.style.removeProperty('--energy')
        lastBeatTarget.style.removeProperty('--vocal')
        lastBeatTarget = null
      }
    }

    const clearLineWords = (lineIdx: number) => {
      if (lineIdx < 0) return
      const lineEl = lineRefs.current.get(lineIdx)
      if (lineEl) {
        lineEl.style.removeProperty('--beat')
        lineEl.style.removeProperty('--energy')
        lineEl.style.removeProperty('--vocal')
      }
      const count = lineWordsRef.current[lineIdx]?.length ?? 0
      for (let w = 0; w < count; w++) {
        const el = wordRefs.current.get(`${lineIdx}:${w}`)
        if (!el) continue
        paintWord(el, 0, false, false)
      }
    }

    let firstSample = true
    let lastWordSample: number | null = null
    const pendingBursts: Array<{ el: HTMLElement; fx: WordBurst['fx']; variant: WordBurst['variant'] }> = []
    const syncFrame = (playbackMs: number, wallNow: number) => {
      const dtMs = Math.max(1, Math.min(64, wallNow - beatSmoothRef.current.lastWall))
      beatSmoothRef.current.lastWall = wallNow

      const beatMs = playbackMs
      const serial = engine.seekSerial
      let nowMs = lyricClock(Math.max(0, playbackMs), shift)
      if (serial !== seenSeekSerialRef.current) {
        seenSeekSerialRef.current = serial
        burstsRef.current.length = 0
        wakeSparks.current?.()
        lastSeekWallRef.current = wallNow
        if (!seekLockRef.current || seekLockRef.current.serial !== serial) {
          const extIdx = lyrics.synced ? findActiveLineIndex(lyrics.lines, nowMs) : -1
          const extBegin = extIdx >= 0 ? (lyrics.lines[extIdx]?.begin ?? nowMs) : 0
          seekLockRef.current = {
            idx: extIdx,
            lineBeginMs: extBegin,
            nextBeginMs: extIdx >= 0 ? lyrics.lines[extIdx + 1]?.begin : undefined,
            targetMs: nowMs,
            startedAt: wallNow,
            untilWall: wallNow + 950,
            serial,
          }
        }
        lastSampleMsRef.current = nowMs
      } else {
        const prevMs = lastSampleMsRef.current
        const wrappedTrack = prevMs > 10_000 && nowMs < 2_000
        if (!wrappedTrack && prevMs >= 0 && nowMs < prevMs && prevMs - nowMs <= 950) {
          nowMs = prevMs
        } else {
          lastSampleMsRef.current = nowMs
        }
      }

      const lock = seekLockRef.current
      if (lock) {
        const lockAge = wallNow - lock.startedAt
        if (wallNow > lock.untilWall) {
          seekLockRef.current = null
        } else if (nowMs < lock.lineBeginMs) {
          nowMs = lock.targetMs
          lastSampleMsRef.current = Math.max(lastSampleMsRef.current, nowMs)
        } else if (lockAge >= 120) {
          seekLockRef.current = null
        }
      }

      let idx = lyrics.synced ? findActiveLineIndex(lyrics.lines, nowMs) : -1
      if (seekLockRef.current && idx < seekLockRef.current.idx) {
        idx = seekLockRef.current.idx
      }
      const prevIdx = activeIdxRef.current
      if (idx !== prevIdx) {
        clearLineWords(prevIdx)
        activeIdxRef.current = idx
        lastWordIdxRef.current = -1
        if (idx >= 0) linePulseRef.current = 0.85
        setActiveIndex(idx)
      }

      const canBurst = activeVisible && effectsOn && particlesOnRef.current && isPlaying && !seekLockRef.current
      pendingBursts.length = 0
      let activeWordProgress = 0

      if (idx >= 0) {
        const words = lineWordsRef.current[idx] ?? []
        const lineData = effectsOn ? analyzedRef.current?.lineFx.get(idx) : undefined

        if (!wordSyncOn) {
          // Set line-level highlights once, not at the refresh rate of the display.
          if (idx !== prevIdx || firstSample) {
            for (let w = 0; w < words.length; w++) {
              const el = wordRefs.current.get(idx + ':' + w)
              if (!el) continue
              const fx = lineData?.wordFx.get(w)
              const newlyLit = paintWord(el, 0, false, !!fx)
              if (newlyLit && fx && canBurst && lineData?.sparkWords.has(w)) {
                pendingBursts.push({ el, fx, variant: lineData.wordVariant.get(w) ?? 0 })
              }
            }
          }
        } else {
          const lead = leadWordAt(words, nowMs)
          const previous = idx === prevIdx ? lastWordSample : null
          lastWordSample = nowMs
          let currentWordIdx = -1
          for (let w = 0; w < words.length; w++) {
            const word = words[w]!
            if (!needsWordPaint(word, previous, nowMs)) continue
            const p = wordProgressAt(word, nowMs)
            const progress = visualWordProgress(p, word.end - word.begin)
            const active = w === lead && p > 0 && p < 1
            if (active) {
              currentWordIdx = w
              activeWordProgress = Math.sin(Math.PI * p)
            }
            const el = wordRefs.current.get(idx + ':' + w)
            if (!el) continue
            const newlyLit = paintWord(el, progress, active, progress >= 0.26)
            // Inline art already has its own restrained highlight; don't add a
            // second detached burst over it, especially after a seek.
            if (newlyLit && active && canBurst && p < 0.75 && !el.dataset.motif) {
              const fx = karaoke ? sparkForWord(karaoke, w) : lineData?.sparkWords.has(w) ? lineData.wordFx.get(w) : null
              if (fx) pendingBursts.push({ el, fx, variant: lineData?.wordVariant.get(w) ?? 0 })
            }
          }
          if (currentWordIdx >= 0 && currentWordIdx !== lastWordIdxRef.current) {
            lastWordIdxRef.current = currentWordIdx
            wordPulseRef.current = 1
          }
        }
      }

      firstSample = false

      // Smooth three-band envelopes: low-end kick (--beat), broadband (--energy), and vocal formants (--vocal)
      wordPulseRef.current *= Math.exp(-dtMs / 105)
      linePulseRef.current *= Math.exp(-dtMs / 135)

      let targetKick = 0
      let targetEnergy = 0
      let targetVocal = 0
      if (isPlaying && effectsOn) {
        const sampled = sampleBeatAt(waveRef.current.beats, waveRef.current.peaks, duration, beatMs)
        targetEnergy = sampled.energy
        const hasBeatTrack = Boolean(waveRef.current.beats?.length || waveRef.current.peaks?.length)
        const cadenceFallback = hasBeatTrack
          ? Math.max(wordPulseRef.current * 0.18, linePulseRef.current * 0.24)
          : Math.max(wordPulseRef.current * 0.44, linePulseRef.current * 0.5)
        const rawKick = Math.max(sampled.kick, cadenceFallback)
        targetKick = rawKick < 0.04 ? 0 : Math.min(1, rawKick)

        const rawVocal = sampleVocalEnvelopeAt(waveRef.current.vocal, beatMs)
        targetVocal = waveRef.current.vocal?.length
          ? rawVocal
          : Math.min(1, Math.max(activeWordProgress * 0.72, sampled.energy * 0.65))
      }

      stepBeatEnvelope(beatSmoothRef.current, targetKick, targetEnergy, dtMs, targetVocal)

      const beatStr = effectsOn ? beatSmoothRef.current.kick.toFixed(2) : '0'
      const energyStr = effectsOn ? beatSmoothRef.current.energy.toFixed(2) : '0'
      const vocalStr = effectsOn ? (beatSmoothRef.current.vocal ?? 0).toFixed(2) : '0'

      // Update instrumental interlude `• • •` indicator and 1.8s vocal-entry countdown
      const interludeState = effectsOn ? sampleInterlude(gapByAfterLine.get(idx), nowMs) : null
      const nextInterludeKey = interludeState ? interludeState.active.afterLine : null
      if (nextInterludeKey !== activeInterludeRef.current) {
        if (activeInterludeRef.current !== null) {
          const oldEl = interludeRefs.current.get(activeInterludeRef.current)
          if (oldEl) {
            delete oldEl.dataset.active
            oldEl.style.removeProperty('--beat')
          }
        }
        activeInterludeRef.current = nextInterludeKey
        setActiveInterlude(nextInterludeKey)
      }
      if (interludeState && nextInterludeKey !== null) {
        const intEl = interludeRefs.current.get(nextInterludeKey)
        if (intEl) {
          const remaining = Math.ceil((interludeState.active.end - nowMs) / 1000) + ' с'
          if (intEl.dataset.countdown !== remaining) intEl.dataset.countdown = remaining
          if (!intEl.dataset.active) intEl.dataset.active = 'true'
          intEl.style.setProperty('--dot0', interludeState.dots[0].toFixed(3))
          intEl.style.setProperty('--dot1', interludeState.dots[1].toFixed(3))
          intEl.style.setProperty('--dot2', interludeState.dots[2].toFixed(3))
          intEl.style.setProperty('--beat', beatStr)
        }
      }

      const beatChanged = beatStr !== lastBeatStr
      const energyChanged = energyStr !== lastEnergyStr
      const vocalChanged = vocalStr !== lastVocalStr
      const valuesChanged = beatChanged || energyChanged || vocalChanged
      const actualCues = lineWordsRef.current[idx]?.length
      const needsBeat = !karaoke || karaoke === 'spectrum' || !actualCues
      const targetEl = needsBeat && idx >= 0 ? lineRefs.current.get(idx) ?? null : null
      const targetChanged = targetEl !== lastBeatTarget

      if (targetChanged) {
        clearBeatTarget()
        lastBeatTarget = targetEl
      }

      // Keep the foreground clock at display rate. The slower ambient layer and its
      // non-inherited consumers do not need 60 style invalidations per second.
      if (targetChanged || (valuesChanged && (wallNow - lastAmbientAt >= 31 || !isPlaying))) {
        lastAmbientAt = wallNow
        lastBeatStr = beatStr
        lastEnergyStr = energyStr
        lastVocalStr = vocalStr
        const mode = analyzedRef.current?.lineFx.get(idx)?.mode
        const edge = mode === 'chorus' || mode === 'drop' ? edgeRef.current : null
        if (beatChanged) {
          glowRef.current?.style.setProperty('--beat', beatStr)
          spotlightRef.current?.style.setProperty('--beat', beatStr)
        }
        if (vocalChanged) {
          glowRef.current?.style.setProperty('--vocal', vocalStr)
          spotlightRef.current?.style.setProperty('--vocal', vocalStr)
        }
        if (energyChanged) glowRef.current?.style.setProperty('--energy', energyStr)
        // The rim and the line may have just become active, unlike the two
        // permanent light layers. Always initialize a new target in full.
        edge?.style.setProperty('--beat', beatStr)
        edge?.style.setProperty('--vocal', vocalStr)
        if (targetChanged || beatChanged) targetEl?.style.setProperty('--beat', beatStr)
        if (targetChanged || vocalChanged) targetEl?.style.setProperty('--vocal', vocalStr)
      }

      // Batch DOM geometry reads AFTER all style/dataset writes to eliminate layout thrashing
      if (pendingBursts.length > 0 && wallNow - lastBurstWallRef.current >= 90) {
        const wrapBox = wrapRef.current?.getBoundingClientRect() ?? null
        if (wrapBox) {
          for (const b of pendingBursts) {
            if (wallNow - lastBurstWallRef.current < 90) break
            const wb = b.el.getBoundingClientRect()
            if (wb.width <= 0 || wb.bottom < wrapBox.top || wb.top > wrapBox.bottom) continue
            lastBurstWallRef.current = wallNow
            burstsRef.current.push({
              x: wb.left - wrapBox.left + wb.width * 0.5,
              y: wb.top - wrapBox.top + wb.height * 0.48,
              fx: b.fx,
              variant: b.variant,
            })
            wakeSparks.current?.()
          }
        }
      }
    }

    syncNowRef.current = syncFrame

    const readPlaybackMs = (wallNow: number) => {
      const leadMs = isPlaying ? (engine.isRemoteClock ? SPOTIFY_LEAD_MS : AUDIO_LEAD_MS) : 0
      if (isEngineAttachedTo(track.key)) {
        const engineMs = engine.getPlaybackPositionMs()
        if (engineMs > 0 || engine.playing) {
          return Math.max(0, engineMs + leadMs)
        }
      }
      const elapsed = isPlaying ? Math.min(1150, Math.max(0, wallNow - clockRef.current.wallMs)) : 0
      return Math.max(0, clockRef.current.baseMs + elapsed + leadMs)
    }

    const initialWall = performance.now()
    if (lyrics.synced) syncFrame(readPlaybackMs(initialWall), initialWall)
    if (
      !activeVisible || !frameSync ||
      (!isPlaying &&
        beatSmoothRef.current.kick === 0 &&
        beatSmoothRef.current.energy === 0 &&
        beatSmoothRef.current.vocal === 0)
    ) {
      return () => {
        syncNowRef.current = null
        clearBeatTarget()
      }
    }

    let raf = 0
    let previousFrame = initialWall
    const tick = (wallNow: number) => {
      // Keep sub-frame clock precision without doing layout work at 144 / 240 Hz.
      if (wallNow - previousFrame < 15) {
        raf = requestAnimationFrame(tick)
        return
      }
      previousFrame = wallNow
      syncFrame(readPlaybackMs(wallNow), wallNow)
      if (
        isPlaying ||
        beatSmoothRef.current.kick > 0 ||
        beatSmoothRef.current.energy > 0 ||
        beatSmoothRef.current.vocal > 0
      ) {
        raf = requestAnimationFrame(tick)
      }
    }
    raf = requestAnimationFrame(tick)
    return () => {
      syncNowRef.current = null
      clearBeatTarget()
      cancelAnimationFrame(raf)
    }
  }, [track.key, isPlaying, activeVisible, duration, lyrics, effectsOn, wordSyncOn, frameSync, karaoke, semanticOn, lineWords, gapByAfterLine, shift])

  const syncSpotlight = useCallback(() => {
    const spotEl = spotlightRef.current
    if (!spotEl) return
    const focusEl =
      activeInterlude !== null
        ? (interludeRefs.current.get(activeInterlude) ?? lineRefs.current.get(activeIndex) ?? null)
        : activeIndex >= 0
          ? (lineRefs.current.get(activeIndex) ?? null)
          : null

    if (focusEl && lyrics.synced && effectsOn) {
      const y = Math.round(focusEl.offsetTop - 6)
      const h = Math.max(36, Math.round(focusEl.offsetHeight + 12))
      if (spotCacheRef.current.y !== y || spotCacheRef.current.h !== h) {
        spotCacheRef.current = { y, h }
        spotEl.style.setProperty('--spot-y', `${y}px`)
        spotEl.style.setProperty('--spot-h', `${h}px`)
      }
      if (spotEl.dataset.visible !== 'true') spotEl.dataset.visible = 'true'
    } else {
      spotCacheRef.current = { y: -9999, h: -1 }
      delete spotEl.dataset.visible
    }
  }, [activeIndex, activeInterlude, lyrics.synced, effectsOn])

  // Measure synchronously after DOM commit and re-measure automatically on any list/line resize or font swap
  useLayoutEffect(() => {
    syncSpotlight()
    const listEl = listRef.current
    const focusEl =
      activeInterlude !== null
        ? (interludeRefs.current.get(activeInterlude) ?? lineRefs.current.get(activeIndex) ?? null)
        : activeIndex >= 0
          ? (lineRefs.current.get(activeIndex) ?? null)
          : null
    if (!listEl || typeof ResizeObserver === 'undefined') return
    const box = scrollRef.current
    let width = box?.clientWidth
    let height = box?.clientHeight
    const ro = new ResizeObserver(() => {
      syncSpotlight()
      if (!box || !focusEl || !sheetOpen || browsing) return
      if (width !== box.clientWidth || height !== box.clientHeight) {
        width = box.clientWidth
        height = box.clientHeight
        scrollWithin(focusEl, 'center', false)
      }
    })
    ro.observe(listEl)
    if (box) ro.observe(box)
    if (focusEl) ro.observe(focusEl)
    return () => ro.disconnect()
  }, [syncSpotlight, activeIndex, activeInterlude, theater, browsing, sheetOpen])

  // Smooth spring scroll on line or interlude transitions (and snap immediately when re-opening NowPlaying)
  const wasSheetOpenRef = useRef(sheetOpen)
  useEffect(() => {
    const justOpened = sheetOpen && !wasSheetOpenRef.current
    wasSheetOpenRef.current = sheetOpen
    const prevIdx = prevScrolledIdxRef.current
    prevScrolledIdxRef.current = activeIndex
    if (!sheetOpen || browsing) return
    const focusEl =
      activeInterlude !== null
        ? (interludeRefs.current.get(activeInterlude) ?? lineRefs.current.get(activeIndex) ?? null)
        : activeIndex >= 0
          ? (lineRefs.current.get(activeIndex) ?? null)
          : null
    if (!lyrics.synced || !focusEl) return
    const recentMultiLineSeek = performance.now() - lastSeekWallRef.current < 320 && Math.abs(activeIndex - prevIdx) > 1
    scrollWithin(focusEl, 'center', !still && !recentMultiLineSeek && !justOpened)
  }, [activeIndex, activeInterlude, lyrics.synced, theater, sheetOpen, still, browsing, lyricCfg.textSize, lyricCfg.centered, karaoke])

  const seekToLine = useCallback((index: number) => {
    const begin = lyrics.lines[index]?.begin
    if (begin === undefined || !Number.isFinite(begin) || !lyrics.synced || usePlayer.getState().current?.key !== track.key) return
    leaveSearch()
    setReaderLine(null)
    const nextBegin = lyrics.lines[index + 1]?.begin
    const now = performance.now()
    setReading(false)
    const adjusted = audioClock(begin, shift)
    const next = nextBegin === undefined ? undefined : audioClock(nextBegin, shift)
    seek(lineSeekSeconds(adjusted, next))
    seekLockRef.current = {
      idx: index, lineBeginMs: begin, nextBeginMs: nextBegin, targetMs: begin,
      startedAt: now, untilWall: now + 1450, serial: engine.seekSerial,
    }
    lastSeekWallRef.current = now
    lastSampleMsRef.current = begin
    syncNowRef.current?.(adjusted, now)
  }, [lyrics, seek, shift, track.key, leaveSearch])

  const chooseLine = (readOnly: boolean) => {
    const index = results.selected
    if (index === null) return
    if (canJump && !readOnly) seekToLine(index)
    else {
      leaveSearch()
      if (lyrics.synced) {
        setReading(true)
        setReaderLine(canJump ? index : null)
      }
    }
    focusLine(index)
  }

  const startReading = () => {
    const box = scrollRef.current
    // Scrolling while previewing a match should not silently turn off follow mode.
    if (!finder.open && lyrics.synced && box && box.scrollHeight > box.clientHeight + 1) setReading(true)
  }

  // Extract the track's 3-color cover triad (shared LRU cache with NowPlayingBackdrop) so lyric neutrals harmonize
  const coverSrc = track.cover?.m || track.cover?.l || track.cover?.s
  const [coverColors, setCoverColors] = useState<{ url: string; triplet: [string, string, string] | null } | null>(null)

  useEffect(() => {
    if (!coverSrc) {
      setCoverColors(null)
      return
    }
    let alive = true
    void artworkPalette(coverSrc).then((pal) => {
      if (!alive) return
      setCoverColors({
        url: coverSrc,
        triplet: pal ? [toCss(pal[0]), toCss(pal[1]), toCss(pal[2])] : null,
      })
    })
    return () => {
      alive = false
    }
  }, [coverSrc])

  const wrapStyle = useMemo(() => {
    const activeTriplet = coverSrc && coverColors?.url === coverSrc ? coverColors.triplet : null
    const [c1, c2, c3] = activeTriplet ?? MOOD_TRIPLETS[analyzed?.mood ?? 'default']
    return {
      ['--ly-c1' as string]: c1,
      ['--ly-c2' as string]: c2,
      ['--ly-c3' as string]: c3,
    } as CSSProperties
  }, [coverSrc, coverColors, analyzed?.mood])

  const activeLineMode = effectsOn && activeIndex >= 0 ? analyzed?.lineFx.get(activeIndex)?.mode : undefined

  const renderInterlude = (afterLine: number) => {
    const gap = gapByAfterLine.get(afterLine)
    if (!gap || !effectsOn) return null
    const shown = activeInterlude === afterLine
    return (
      <button
        key={`interlude:${track.key}:${afterLine}`}
        ref={(el) => {
          if (el) interludeRefs.current.set(afterLine, el)
          else interludeRefs.current.delete(afterLine)
        }}
        type="button"
        className={s.interlude}
        data-active={shown ? 'true' : undefined}
        title="Перейти к вступлению вокала"
        aria-label="Инструментальный проигрыш — перейти к следующей строке"
        onClick={() => seekToLine(afterLine + 1)}
      >
        <span className={s.interludeTrack} aria-hidden="true">
          <i className={s.interludeDot} data-dot="0" />
          <i className={s.interludeDot} data-dot="1" />
          <i className={s.interludeDot} data-dot="2" />
        </span>
      </button>
    )
  }

  return (
    <div
      ref={wrapRef}
      className={s.wrap + ' ' + k.stage}
      data-karaoke={wordsActive ? karaoke : undefined}
      data-meaning={semanticOn || undefined}
      data-size={lyricCfg.textSize}
      data-centered={lyricCfg.centered || undefined}
      data-reading={browsing || undefined}
      style={wrapStyle}
      data-synced={lyrics.synced ? 'true' : 'false'}
      data-word-sync={wordsActive ? 'true' : 'false'}
      data-effects={effectsOn ? 'true' : 'false'}
      data-still={still || undefined}
      data-mood={effectsOn ? analyzed?.mood : undefined}
      data-active-mode={activeLineMode}
      data-theater={theater ? 'true' : 'false'}
      data-playing={isPlaying && activeVisible ? 'true' : 'false'}
    >
      <div ref={glowRef} className={s.glow} aria-hidden="true" />
      <div ref={edgeRef} className={s.edgeAura} aria-hidden="true" />
      <ParticlesCanvas
        mode="sparks"
        enabled={effectsOn && lyricCfg.particles && sheetOpen && sparkSource}
        playing={isPlaying && sheetOpen}
        burstsRef={burstsRef}
        wakeRef={wakeSparks}
        className={s.particles}
      />

      <div className={s.toolbar}>
        {finder.open ? (
          <PanelFindBar finder={finder} results={results} label="Поиск по тексту"
            placeholder="Найти слова или фразу" selectedName={matchName}
            actionLabel={canJump ? 'Перейти к моменту строки' : 'Читать отсюда'}
            secondaryLabel={canJump ? 'Читать без перемотки' : undefined}
            hint={lyrics.synced
              ? 'Стрелки вверх и вниз — совпадения. Enter — перейти к строке. Shift + Enter — читать без перемотки. Esc — закрыть.'
              : 'Стрелки вверх и вниз — совпадения. Enter — читать отсюда без перемотки. Esc — вернуться.'}
            activate={chooseLine}
          />
        ) : (
          <>
            <div className={s.status} title={lyrics.synced ? undefined : 'У источника нет привязки к аудио. Текст можно прокручивать вручную.'}>
              {lyrics.synced ? <AudioLines size={15} aria-hidden /> : <Text size={15} aria-hidden />}
              <span>{!lyrics.synced ? 'Обычный текст' : !wordsActive ? 'По строкам' : grouped ? 'По фразам' : 'По словам'}</span>
              {karaoke && wordsActive && <span className={s.styleName}>{KARAOKE_META[karaoke].label}</span>}
              {!lyrics.synced && <span className={s.plainNote}>Без синхронизации</span>}
            </div>
            <div className={s.syncTools}>
              <PanelFindButton finder={finder} label="Поиск по тексту" />
              {lyrics.synced && <>
                <button ref={shiftButton} type="button" className={s.follow} aria-label="Сдвиг текста"
                  title={'Сдвиг текста · ' + formatShift(shift)} aria-expanded={shiftOpen}
                  data-offset={shift !== 0 || undefined} onClick={() => setShiftOpen(!shiftOpen)}>
                  <Timer size={15} aria-hidden /><span>{shift !== 0 ? formatShift(shift) : 'Сдвиг'}</span>
                </button>
                <button type="button" className={s.follow} aria-pressed={!reading} aria-label="Автопрокрутка"
                  onClick={() => { setReaderLine(null); setReading(current => !current) }}
                  title={reading ? 'Вернуться к звучащей строке' : 'Остановить автопрокрутку для чтения'}>
                  <LocateFixed size={15} aria-hidden /><span>{reading ? 'К строке' : 'Авто'}</span>
                </button>
              </>}
            </div>
          </>
        )}
      </div>
      {lyrics.synced && shiftOpen && (
        <div className={s.shiftPanel} role="group" aria-label="Синхронизация текста" onKeyDown={event => {
          if (event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); closeShift() }
          else if (event.key.startsWith('Arrow') || ['Home', 'End'].includes(event.key)) event.stopPropagation()
        }}>
          <div className={s.shiftTitle}>
            <strong>Сдвиг текста</strong>
            <output aria-live="polite">{formatShift(shift)}</output>
            <button type="button" title="Сбросить сдвиг" aria-label="Сбросить сдвиг" disabled={!shift} onClick={() => changeShift(0)}><RotateCcw size={14} /></button>
            <button type="button" title="Закрыть" aria-label="Закрыть сдвиг" onClick={closeShift}><X size={16} /></button>
          </div>
          <div className={s.shiftControls}>
            <button type="button" disabled={shift <= -MAX_SHIFT} aria-label="Показать текст на 0,1 секунды раньше" onClick={() => changeShift(shift - SHIFT_STEP)}><Minus size={14} />Раньше</button>
            <input type="range" min={-MAX_SHIFT} max={MAX_SHIFT} step={SHIFT_STEP} value={shift}
              aria-label="Задержка текста" aria-valuetext={formatShift(shift)} onChange={event => changeShift(Number(event.target.value))} />
            <button type="button" disabled={shift >= MAX_SHIFT} aria-label="Показать текст на 0,1 секунды позже" onClick={() => changeShift(shift + SHIFT_STEP)}>Позже<Plus size={14} /></button>
          </div>
          <div className={s.shiftHint}>{!shiftSaved ? 'Не удалось сохранить. Сдвиг действует до закрытия.' :
            shift === 0 ? 'Только для этого трека. Если слова спешат, нажмите «Позже».' :
              'Слова появятся на ' + formatShift(Math.abs(shift)).slice(1) + (shift > 0 ? ' позже' : ' раньше') + ' · Сохранено на устройстве'}</div>
        </div>
      )}
      <div ref={scrollRef} className={s.scrollHost} tabIndex={lyrics.synced ? undefined : 0}
        role="region" aria-label={lyrics.synced ? 'Синхронизированный текст' : 'Текст без синхронизации'}
        onWheel={event => { if (event.deltaY) startReading() }}
        onTouchMove={startReading}
        onPointerDown={event => {
          const box = event.currentTarget
          if (event.target === box && event.clientX >= box.getBoundingClientRect().right - 14) startReading()
        }}
        onKeyDown={event => {
          if (!lyrics.synced || !(event.target instanceof HTMLButtonElement) || event.altKey || event.ctrlKey ||
            event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return
          const index = Number(event.target.dataset.line)
          if (!Number.isFinite(index)) return
          const next = lineKeyTarget(event.key, index, lyrics.lines.length, event.currentTarget.clientHeight,
            i => lineRefs.current.get(i)?.offsetTop ?? null)
          if (next === null) return
          event.preventDefault()
          event.stopPropagation()
          const line = lineRefs.current.get(next)
          if (!line) return
          leaveSearch()
          setReading(true)
          setReaderLine(next)
          line.focus({ preventScroll: true })
          scrollWithin(line, 'center', false)
        }}>
        <div ref={listRef} className={s.list}>
          <div ref={spotlightRef} className={s.spotlight} aria-hidden="true" />
          {renderInterlude(-1)}
          {lyrics.lines.map((line, i) => {
            const isActive = lyrics.synced && i === activeIndex && activeInterlude !== i
            const isPast = lyrics.synced && activeIndex >= 0 && (i < activeIndex || (i === activeIndex && activeInterlude === i))
            const dist = !lyrics.synced
              ? 0
              : activeIndex >= 0
                ? Math.min(4, Math.abs(i - activeIndex))
                : Math.min(4, i + 1)
            return (
              <Fragment key={track.key + ':' + i + ':' + (line.begin ?? 'u')}>
                <LyricLine line={line} index={i} active={isActive} past={isPast} distance={dist}
                  canSeek={lyrics.synced && Number.isFinite(line.begin)}
                  tabStop={cursor === i}
                  words={lineWords[i] ?? EMPTY_WORDS} analysis={analyzed?.lineFx.get(i)} shift={shift}
                  lineRefs={lineRefs} wordRefs={wordRefs} onSeek={seekToLine} />
                {renderInterlude(i)}
              </Fragment>
            )
          })}

          <div className={s.metaBar}>
            {lyrics.credits && <span>{lyrics.credits}</span>}
            {fromVk && (!lyrics.source || lyrics.source === 'vk') && !lyrics.credits?.includes('ВКонтакте') && (
              <span>Подобрано по базе ВКонтакте</span>
            )}
            {footer}
          </div>
        </div>
      </div>
    </div>
  )
}
