import '@fontsource-variable/onest/wght.css'
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { artworkPalette, toCss } from '../lib/color'
import { scrollWithin } from '../lib/scrollWithin'
import { useSettings } from '../lib/settings'
import { useWindowVisibility } from '../lib/windowVisibility'
import { engine } from '../player/engine'
import { isEngineAttachedTo, livePlaybackPositionMs, usePlayer } from '../player/store'
import { useWaveform } from '../player/waveformStore'
import type { Lyrics, Track } from '../vk/models'
import s from './AnimatedLyrics.module.css'
import { sampleBeatAt, sampleVocalEnvelopeAt, stepBeatEnvelope } from './beats'
import { analyzeLyricsOffline, type TrackMood } from './effects'
import { ParticlesCanvas, type WordBurst } from './ParticlesCanvas'
import {
  buildLyricsWords,
  computeWordProgress,
  findActiveLineIndex,
  findInterludeGaps,
  lineSeekSeconds,
  sampleInterludeProgress,
} from './timing'

/** Compensate OS/decoder audio pipeline latency so karaoke wipes hit on real ear arrival. */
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
  const duration = usePlayer((p) => p.duration || track.duration)
  const seek = usePlayer((p) => p.seek)
  const lyricCfg = useSettings((st) => st.lyrics)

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
  const effectsOn = lyricCfg.effects && lyrics.synced
  const wordSyncOn = lyricCfg.wordSync && lyrics.synced

  const lineWords = useMemo(() => buildLyricsWords(lyrics.lines, activeVocal), [lyrics.lines, activeVocal])
  const lineWordsRef = useRef(lineWords)
  lineWordsRef.current = lineWords
  const interludeGaps = useMemo(
    () => (lyrics.synced ? findInterludeGaps(lyrics.lines, lineWords) : []),
    [lyrics.synced, lyrics.lines, lineWords],
  )
  const interludeGapsRef = useRef(interludeGaps)
  interludeGapsRef.current = interludeGaps
  const gapByAfterLine = useMemo(() => new Map(interludeGaps.map((g) => [g.afterLine, g])), [interludeGaps])
  const analyzed = useMemo(
    () => (effectsOn ? analyzeLyricsOffline(lyrics.lines, lineWords) : null),
    [effectsOn, lyrics.lines, lineWords],
  )
  const analyzedRef = useRef(analyzed)
  analyzedRef.current = analyzed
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
        el.style.removeProperty('--wp')
        delete el.dataset.wordActive
        delete el.dataset.wordLit
        const unit = el.parentElement
        if (unit && unit.dataset.fx) delete unit.dataset.lit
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
    setActiveIndex(-1)
    setActiveInterlude(null)
  }, [track.key, lyrics])

  // Sync clock ref directly from player store without subscribing the React tree to 4Hz position ticks
  useEffect(() => {
    const syncFromPos = (posSec: number, playingNow: boolean) => {
      const baseMs = posSec * 1000
      const now = performance.now()
      clockRef.current = { baseMs, wallMs: now }
      if (!playingNow) {
        syncNowRef.current?.(livePlaybackPositionMs(track.key), now)
      }
    }
    const cur = usePlayer.getState()
    syncFromPos(cur.position, isPlaying)
    return usePlayer.subscribe((state, prev) => {
      if (state.position !== prev.position) {
        syncFromPos(state.position, state.isPlaying)
      }
    })
  }, [track.key, isPlaying])

  useEffect(() => {
    let lastBeatTarget: HTMLElement | null = null
    let lastBeatStr = ''
    let lastEnergyStr = ''
    let lastVocalStr = ''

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
        el.style.removeProperty('--wp')
        delete el.dataset.wordActive
        delete el.dataset.wordLit
        const unit = el.parentElement
        if (unit && unit.dataset.fx) delete unit.dataset.lit
      }
    }

    const syncFrame = (playbackMs: number, wallNow: number) => {
      const dtMs = Math.max(1, Math.min(64, wallNow - beatSmoothRef.current.lastWall))
      beatSmoothRef.current.lastWall = wallNow

      const beatMs = playbackMs
      const serial = engine.seekSerial
      let nowMs = Math.max(0, playbackMs)
      if (serial !== seenSeekSerialRef.current) {
        seenSeekSerialRef.current = serial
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

      const canBurst = effectsOn && particlesOnRef.current && isPlaying && !seekLockRef.current
      const pendingBursts: Array<{ el: HTMLElement; fx: WordBurst['fx']; variant: WordBurst['variant'] }> = []
      let activeWordProgress = 0

      if (idx >= 0) {
        const words = lineWordsRef.current[idx] ?? []
        const lineData = effectsOn ? analyzedRef.current?.lineFx.get(idx) : undefined

        if (!wordSyncOn) {
          if (!effectsOn) {
            clearLineWords(idx)
          } else {
            for (let w = 0; w < words.length; w++) {
              const el = wordRefs.current.get(`${idx}:${w}`)
              if (!el) continue
              el.style.removeProperty('--wp')
              delete el.dataset.wordActive
              const unit = el.parentElement
              const fx = lineData?.wordFx.get(w)
              if (fx) {
                const wasLit = el.dataset.wordLit === 'true'
                el.dataset.wordLit = 'true'
                if (unit && unit.dataset.fx) unit.dataset.lit = 'true'
                if (!wasLit && canBurst && lineData?.sparkWords.has(w)) {
                  pendingBursts.push({ el, fx, variant: lineData.wordVariant.get(w) ?? 0 })
                }
              } else {
                delete el.dataset.wordLit
                if (unit && unit.dataset.fx) delete unit.dataset.lit
              }
            }
          }
        } else {
          const progresses = computeWordProgress(words, nowMs)
          let currentWordIdx = -1

          for (let w = 0; w < words.length; w++) {
            const rawWord = words[w]!
            const durMs = Math.max(1, rawWord.end - rawWord.begin)
            const p = progresses[w] ?? 0
            const sustainAlpha = durMs > 320 ? Math.min(1, (durMs - 320) / 520) : 0
            const easedHold = p <= 0 ? 0 : p >= 1 ? 1 : 0.5 - 0.5 * Math.cos(Math.PI * Math.pow(p, 1.08))
            const visualP = p <= 0 ? 0 : p >= 1 ? 1 : p * (1 - sustainAlpha * 0.45) + easedHold * (sustainAlpha * 0.45)
            const el = wordRefs.current.get(`${idx}:${w}`)
            if (p > 0.01 && p < 0.995) {
              currentWordIdx = w
              activeWordProgress = Math.sin(Math.PI * p)
            }
            if (!el) continue
            el.style.setProperty('--wp', `${(visualP * 100).toFixed(1)}%`)
            if (p > 0.01 && p < 0.995) el.dataset.wordActive = 'true'
            else delete el.dataset.wordActive

            const wasLit = el.dataset.wordLit === 'true'
            const unit = el.parentElement
            if (visualP >= 0.26) {
              el.dataset.wordLit = 'true'
              if (unit && unit.dataset.fx) unit.dataset.lit = 'true'
              const fx = lineData?.wordFx.get(w)
              if (!wasLit && fx && canBurst && lineData?.sparkWords.has(w)) {
                pendingBursts.push({ el, fx, variant: lineData.wordVariant.get(w) ?? 0 })
              }
            } else {
              delete el.dataset.wordLit
              if (unit && unit.dataset.fx) delete unit.dataset.lit
            }
          }
          if (currentWordIdx >= 0 && currentWordIdx !== lastWordIdxRef.current) {
            lastWordIdxRef.current = currentWordIdx
            wordPulseRef.current = 1
          }
        }
      }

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

      const beatStr = effectsOn ? beatSmoothRef.current.kick.toFixed(3) : '0'
      const energyStr = effectsOn ? beatSmoothRef.current.energy.toFixed(3) : '0'
      const vocalStr = effectsOn ? (beatSmoothRef.current.vocal ?? 0).toFixed(3) : '0'

      // Update instrumental interlude `• • •` indicator and 1.8s vocal-entry countdown
      const interludeState =
        effectsOn && interludeGapsRef.current.length > 0
          ? sampleInterludeProgress(interludeGapsRef.current, nowMs)
          : null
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
          intEl.dataset.active = 'true'
          intEl.style.setProperty('--dot0', interludeState.dots[0].toFixed(3))
          intEl.style.setProperty('--dot1', interludeState.dots[1].toFixed(3))
          intEl.style.setProperty('--dot2', interludeState.dots[2].toFixed(3))
          intEl.style.setProperty('--beat', beatStr)
        }
      }

      const valuesChanged = beatStr !== lastBeatStr || energyStr !== lastEnergyStr || vocalStr !== lastVocalStr
      const targetEl = lyrics.synced ? (idx >= 0 ? lineRefs.current.get(idx) ?? null : null) : wrapRef.current
      const targetChanged = targetEl !== lastBeatTarget

      if (targetChanged) {
        clearBeatTarget()
        lastBeatTarget = targetEl
      }

      if (valuesChanged || targetChanged) {
        lastBeatStr = beatStr
        lastEnergyStr = energyStr
        lastVocalStr = vocalStr
        const wrapEl = wrapRef.current
        if (wrapEl) {
          wrapEl.style.setProperty('--beat', beatStr)
          wrapEl.style.setProperty('--energy', energyStr)
          wrapEl.style.setProperty('--vocal', vocalStr)
        }
        const glowEl = glowRef.current
        if (glowEl) {
          glowEl.style.setProperty('--beat', beatStr)
          glowEl.style.setProperty('--energy', energyStr)
          glowEl.style.setProperty('--vocal', vocalStr)
        }
        if (targetEl) {
          targetEl.style.setProperty('--beat', beatStr)
          targetEl.style.setProperty('--energy', energyStr)
          targetEl.style.setProperty('--vocal', vocalStr)
        }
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

    syncFrame(readPlaybackMs(performance.now()), performance.now())
    if (
      !visible ||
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
    const tick = (wallNow: number) => {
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
  }, [track.key, isPlaying, visible, duration, lyrics, effectsOn, wordSyncOn])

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
    const ro = new ResizeObserver(() => syncSpotlight())
    ro.observe(listEl)
    if (focusEl) ro.observe(focusEl)
    return () => ro.disconnect()
  }, [syncSpotlight, activeIndex, activeInterlude, theater])

  // Smooth spring scroll on line or interlude transitions
  useEffect(() => {
    const prevIdx = prevScrolledIdxRef.current
    prevScrolledIdxRef.current = activeIndex
    const focusEl =
      activeInterlude !== null
        ? (interludeRefs.current.get(activeInterlude) ?? lineRefs.current.get(activeIndex) ?? null)
        : activeIndex >= 0
          ? (lineRefs.current.get(activeIndex) ?? null)
          : null
    if (!lyrics.synced || !focusEl) return
    const recentMultiLineSeek = performance.now() - lastSeekWallRef.current < 320 && Math.abs(activeIndex - prevIdx) > 1
    scrollWithin(focusEl, 'center', !recentMultiLineSeek)
  }, [activeIndex, activeInterlude, lyrics.synced, theater])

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
        onClick={() => {
          const nextIdx = afterLine + 1
          const nextAfter = lyrics.lines[nextIdx + 1]?.begin
          const nowWall = performance.now()
          seek(lineSeekSeconds(gap.end, nextAfter))
          lastSeekWallRef.current = nowWall
          lastSampleMsRef.current = gap.end
          syncNowRef.current?.(gap.end, nowWall)
        }}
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
      className={s.wrap}
      style={wrapStyle}
      data-synced={lyrics.synced ? 'true' : 'false'}
      data-word-sync={wordSyncOn ? 'true' : 'false'}
      data-effects={effectsOn ? 'true' : 'false'}
      data-mood={effectsOn ? analyzed?.mood : undefined}
      data-active-mode={activeLineMode}
      data-theater={theater ? 'true' : 'false'}
      data-playing={isPlaying ? 'true' : 'false'}
    >
      <div ref={glowRef} className={s.glow} aria-hidden="true" />
      <div className={s.edgeAura} aria-hidden="true" />
      <ParticlesCanvas
        mode="sparks"
        enabled={effectsOn && lyricCfg.particles}
        playing={isPlaying}
        burstsRef={burstsRef}
        className={s.particles}
      />

      <div className={s.scrollHost}>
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
            const lineAnalysis = effectsOn ? analyzed?.lineFx.get(i) : undefined
            const words = lineWords[i] ?? []
            const canSeek = lyrics.synced && line.begin !== undefined

            return (
              <Fragment key={`${track.key}:${i}:${line.begin ?? 'u'}`}>
                <button
                  ref={(el) => {
                    if (el) lineRefs.current.set(i, el)
                    else lineRefs.current.delete(i)
                  }}
                  type="button"
                  className={s.line}
                  disabled={!canSeek}
                  data-active={isActive ? 'true' : undefined}
                  data-past={isPast ? 'true' : undefined}
                  data-dist={dist}
                  data-line-mode={effectsOn ? lineAnalysis?.mode : undefined}
                  onClick={() => {
                    if (!canSeek || line.begin === undefined) return
                    const nextBegin = lyrics.lines[i + 1]?.begin
                    const playbackSec = lineSeekSeconds(line.begin, nextBegin)
                    const nowWall = performance.now()
                    seek(playbackSec)
                    seekLockRef.current = {
                      idx: i,
                      lineBeginMs: line.begin,
                      nextBeginMs: nextBegin,
                      targetMs: line.begin,
                      startedAt: nowWall,
                      untilWall: nowWall + 1450,
                      serial: engine.seekSerial,
                    }
                    lastSampleMsRef.current = line.begin
                    syncNowRef.current?.(line.begin, nowWall)
                  }}
                >
                  <span className={s.lineInner}>
                    {words.length > 0
                      ? words.map((w, wi) => {
                          const k = `${i}:${wi}`
                          const fx = effectsOn ? lineAnalysis?.wordFx.get(wi) : undefined
                          const variant = fx ? lineAnalysis?.wordVariant.get(wi) ?? 0 : undefined
                          const wordEl = (
                            <span
                              ref={(el) => {
                                if (el) wordRefs.current.set(k, el)
                                else wordRefs.current.delete(k)
                              }}
                              className={s.word}
                              data-fx={fx}
                              data-var={variant}
                            >
                              {w.text}
                            </span>
                          )
                          return (
                            <Fragment key={k}>
                              {fx ? (
                                <span className={s.wordUnit} data-fx={fx} data-var={variant} data-text={w.text}>
                                  {wordEl}
                                </span>
                              ) : (
                                wordEl
                              )}
                              {wi < words.length - 1 ? ' ' : ''}
                            </Fragment>
                          )
                        })
                      : line.text}
                  </span>
                </button>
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
