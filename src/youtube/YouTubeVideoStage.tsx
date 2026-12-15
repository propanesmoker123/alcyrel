import { useQuery } from '@tanstack/react-query'
import { Check, ChevronLeft, ChevronRight, Gauge, Headphones, SlidersHorizontal, Sparkles, Subtitles } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { useUi } from '../app/ui'
import { speakerLevel } from '../app/MiniPlayer'
import { IconButton, Spinner } from '../components/controls'
import { IconBackward, IconEqualizer, IconForward, IconPause, IconPlay, IconSpeaker } from '../components/Icons'
import { Slider } from '../components/Slider'
import { artworkPalette, toCss } from '../lib/color'
import { formatTime } from '../lib/format'
import { useSettings } from '../lib/settings'
import { useWindowVisibility } from '../lib/windowVisibility'
import { sampleBeatAt, sampleVocalEnvelopeAt, stepBeatEnvelope } from '../lyrics/beats'
import { engine } from '../player/engine'
import { isEqualizerActive, useEqualizer } from '../player/equalizer'
import { usePlayer } from '../player/store'
import { useWaveform } from '../player/waveformStore'
import type { Track } from '../vk/models'
import { extractVideoId, fetchYouTubeCaptionLines } from './api'
import { useYtLocal } from './localStore'
import { useYtStreamMeta } from './streamCache'
import {
  formatPlaybackSpeedLabel,
  PLAYBACK_SPEED_OPTIONS,
  resolveActiveVideoFormat,
  resolveVideoStageKeyAction,
  type YtQualityPreference,
} from './videoShortcuts'
import s from './YouTubeVideoStage.module.css'

const QUALITY_STORAGE_KEY = 'nocturne:yt-quality'
const CAPTIONS_ON_STORAGE_KEY = 'nocturne:yt-captions-on'
const CAPTIONS_LANG_STORAGE_KEY = 'nocturne:yt-captions-lang'
const ZOOM_FILL_STORAGE_KEY = 'nocturne:yt-zoom-fill'

function loadSavedQualityPref(): YtQualityPreference {
  try {
    if (typeof localStorage === 'undefined') return 'auto'
    const raw = localStorage.getItem(QUALITY_STORAGE_KEY)
    if (!raw || raw === 'auto') return 'auto'
    const n = Number(raw)
    return Number.isFinite(n) && n >= 144 && n <= 4320 ? n : 'auto'
  } catch {
    return 'auto'
  }
}

function saveQualityPref(pref: YtQualityPreference) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(QUALITY_STORAGE_KEY, String(pref))
  } catch {
    /* ignore */
  }
}

function loadBoolStorage(key: string, fallback = false): boolean {
  try {
    if (typeof localStorage === 'undefined') return fallback
    const v = localStorage.getItem(key)
    return v === null ? fallback : v === '1'
  } catch {
    return fallback
  }
}

function saveBoolStorage(key: string, val: boolean) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, val ? '1' : '0')
  } catch {
    /* ignore */
  }
}

function loadSavedCaptionLang(): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(CAPTIONS_LANG_STORAGE_KEY) : null
  } catch {
    return null
  }
}

function saveCaptionLang(lang: string) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(CAPTIONS_LANG_STORAGE_KEY, lang)
  } catch {
    /* ignore */
  }
}

function IconCaptionsBox({ active }: { active: boolean }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect
        x="2.5"
        y="4.5"
        width="19"
        height="14"
        rx="2.5"
        stroke="currentColor"
        strokeWidth="1.85"
      />
      <line x1="6.2" y1="10" x2="11.2" y2="10" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <line x1="14" y1="10" x2="17.8" y2="10" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <line x1="6.2" y1="13.8" x2="9.6" y2="13.8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <line x1="12.4" y1="13.8" x2="17.8" y2="13.8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      {active && (
        <line x1="5" y1="21.2" x2="19" y2="21.2" stroke="#ff0033" strokeWidth="2.4" strokeLinecap="round" />
      )}
    </svg>
  )
}

function IconSettingsGear() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="3.2" stroke="currentColor" strokeWidth="1.9" />
      <path
        d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.08a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function IconTheaterMode({ active }: { active: boolean }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect
        x="2.25"
        y="4.25"
        width="19.5"
        height="15.5"
        rx="2.6"
        stroke="currentColor"
        strokeWidth="1.9"
      />
      <line
        x1="5.5"
        y1="16.25"
        x2="18.5"
        y2="16.25"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        opacity="0.72"
      />
      {active ? (
        <>
          <path
            d="M8.2 8.6L10.6 10.75L8.2 12.9"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M15.8 8.6L13.4 10.75L15.8 12.9"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      ) : (
        <>
          <path
            d="M10.2 8.6L7.8 10.75L10.2 12.9"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M13.8 8.6L16.2 10.75L13.8 12.9"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      )}
    </svg>
  )
}

function IconCinemaExpand({ exit = false }: { exit?: boolean }) {
  if (exit) {
    return (
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M4 9H9V4M9 9L3.8 3.8M20 15H15V20M15 15L20.2 20.2"
          stroke="currentColor"
          strokeWidth="1.95"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    )
  }
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M10 5H5V10M5 5L10.2 10.2M14 19H19V14M19 19L13.8 13.8"
        stroke="currentColor"
        strokeWidth="1.95"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

type SettingsScreen = 'main' | 'quality' | 'speed' | 'captions'

export function YouTubeVideoStage({ track, playing }: { track: Track; playing: boolean }) {
  const videoId = extractVideoId(track)
  const meta = useYtStreamMeta((st) => (videoId ? st.byVideoId[videoId] : undefined))
  const videoFormats = meta?.videoFormats ?? []
  const captionTracks = meta?.captionTracks ?? []

  const nowPlaying = useUi((u) => u.nowPlaying)
  const fullscreen = useUi((u) => u.fullscreen)
  const videoTheater = useUi((u) => u.videoTheater)
  const position = usePlayer((p) => p.position)
  const duration = usePlayer((p) => p.duration || track.duration || 0)
  const isLoading = usePlayer((p) => p.isLoading)
  const volume = usePlayer((p) => p.volume)
  const muted = usePlayer((p) => p.muted)
  const { toggle, next, prev, seek, setVolume, toggleMute } = usePlayer.getState()

  const ambientBg = useSettings((st) => st.lyrics.ambientBg)
  const lowPower = useSettings((st) => st.lowPower)
  const effectsOn = useSettings((st) => st.lyrics.effects)
  const updateLyrics = useSettings((st) => st.updateLyrics)
  const reduced = useReducedMotion()
  const visible = useWindowVisibility((x) => x.visible)

  const [qualityPref, setQualityPref] = useState<YtQualityPreference>(loadSavedQualityPref)
  const [playbackRate, setPlaybackRateState] = useState<number>(() => engine.playbackRate)
  const [captionsOn, setCaptionsOn] = useState<boolean>(() => loadBoolStorage(CAPTIONS_ON_STORAGE_KEY, false))
  const [preferredCaptionLang, setPreferredCaptionLang] = useState<string | null>(loadSavedCaptionLang)
  const [zoomFill, setZoomFill] = useState<boolean>(() => loadBoolStorage(ZOOM_FILL_STORAGE_KEY, false))
  const [naturalAspect, setNaturalAspect] = useState<number>(16 / 9)

  const [menuOpen, setMenuOpen] = useState(false)
  const audioOnly = useYtLocal((x) => x.audioOnly)
  const [menuScreen, setMenuScreen] = useState<SettingsScreen>('main')
  const eqOpen = useEqualizer((eq) => eq.popoverOpen)
  const eqActive = useEqualizer((eq) =>
    isEqualizerActive({
      enabled: eq.enabled,
      presetId: eq.presetId,
      preampDb: eq.preampDb,
      bands: eq.bands,
      bassBoost: eq.bassBoost,
      clarity: eq.clarity,
      stereoWidth: eq.stereoWidth,
      reverb: eq.reverb,
    }),
  )

  const activeFormat = useMemo(
    () => resolveActiveVideoFormat(videoFormats, meta?.videoUrl ?? null, meta?.videoQuality ?? null, qualityPref),
    [videoFormats, meta?.videoUrl, meta?.videoQuality, qualityPref],
  )
  const videoUrl = audioOnly ? null : activeFormat.url
  const [hdPosterFailed, setHdPosterFailed] = useState(false)
  useEffect(() => setHdPosterFailed(false), [videoId])
  const posterSrc =
    audioOnly && videoId && !hdPosterFailed
      ? `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`
      : track.cover?.l || track.cover?.m

  const activeCaptionTrack = useMemo(() => {
    if (!captionTracks.length) return null
    if (preferredCaptionLang) {
      const exact = captionTracks.find((c) => c.languageCode === preferredCaptionLang)
      if (exact) return exact
    }
    return captionTracks[0] ?? null
  }, [captionTracks, preferredCaptionLang])

  const captionsQuery = useQuery({
    queryKey: ['yt-stage-captions', videoId, activeCaptionTrack?.baseUrl],
    queryFn: () => fetchYouTubeCaptionLines(activeCaptionTrack!.baseUrl),
    enabled: Boolean(captionsOn && videoId && activeCaptionTrack?.baseUrl),
    staleTime: Infinity,
  })

  const activeCaptionText = useMemo(() => {
    if (!captionsOn || !captionsQuery.data?.length) return null
    const posMs = position * 1000
    const lines = captionsQuery.data
    // Binary search for latest line whose startMs <= posMs + 60
    let lo = 0
    let hi = lines.length - 1
    let idx = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (lines[mid]!.startMs <= posMs + 60) {
        idx = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    if (idx < 0) return null
    const candidate = lines[idx]!
    return posMs <= candidate.endMs + 120 ? candidate.text : null
  }, [captionsOn, captionsQuery.data, position])

  const stageRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const menuWrapRef = useRef<HTMLDivElement>(null)
  const [videoReady, setVideoReady] = useState(false)
  const [idle, setIdle] = useState(false)
  const idleTimer = useRef<number | null>(null)

  const paletteSrc = track.cover?.m || track.cover?.l || track.cover?.s
  const [colors, setColors] = useState<[string, string, string] | null>(null)

  useEffect(() => {
    setVideoReady(false)
  }, [track.key, videoUrl])

  useEffect(() => {
    setNaturalAspect(16 / 9)
  }, [track.key])

  useEffect(() => {
    const syncRate = () => setPlaybackRateState(engine.playbackRate)
    const off = engine.on('state', syncRate)
    return () => {
      off()
    }
  }, [])

  // Close settings menu on outside pointerdown or Escape
  useEffect(() => {
    if (!menuOpen) return
    const onDown = (e: PointerEvent) => {
      if (!menuWrapRef.current?.contains(e.target as Node)) {
        setMenuOpen(false)
        setMenuScreen('main')
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation()
        e.preventDefault()
        setMenuOpen(false)
        setMenuScreen('main')
      }
    }
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [menuOpen])

  useEffect(() => {
    if (!paletteSrc) {
      setColors(null)
      return
    }
    let alive = true
    void artworkPalette(paletteSrc).then((pal) => {
      if (!alive) return
      setColors(pal ? [toCss(pal[0]), toCss(pal[1]), toCss(pal[2])] : null)
    })
    return () => {
      alive = false
    }
  }, [paletteSrc])

  const activeVisible = visible && nowPlaying

  // Sync <video muted> tightly with engine.audio (play/pause + playbackRate + drift < 160ms + instant seek)
  useEffect(() => {
    const v = videoRef.current
    if (!v || !videoUrl) return
    if (!activeVisible) {
      if (!v.paused) v.pause()
      return
    }

    const syncNow = () => {
      const rate = engine.playbackRate
      if (Math.abs(v.playbackRate - rate) > 0.005) {
        v.defaultPlaybackRate = rate
        v.playbackRate = rate
      }
      const target = engine.position
      if (Number.isFinite(target) && Math.abs(v.currentTime - target) > 0.16 * Math.max(1, rate)) {
        try {
          v.currentTime = target
        } catch {
          /* ignore before metadata ready */
        }
      }
      if (playing && v.paused && v.readyState >= 2) {
        void v.play().catch(() => {})
      } else if (!playing && !v.paused) {
        v.pause()
      }
    }

    syncNow()
    const offTime = engine.on('time', syncNow)
    const offState = engine.on('state', syncNow)
    const driftTimer = window.setInterval(syncNow, 450)
    return () => {
      offTime()
      offState()
      window.clearInterval(driftTimer)
    }
  }, [videoUrl, playing, activeVisible, track.key])

  // Beat-reactive Cinema Ambilight envelope (paused in `audioOnly` mode or while paused to eliminate idle GPU/CPU work)
  const reactive = ambientBg && effectsOn && !reduced && !lowPower && !audioOnly
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    if (!reactive || !activeVisible || fullscreen || !playing) {
      el.style.setProperty('--yt-kick', '0')
      el.style.setProperty('--yt-vocal', '0')
      return
    }
    const env = { kick: 0, energy: 0, vocal: 0 }
    let raf = 0
    let last = performance.now()
    let disposed = false

    const tick = (now: number) => {
      if (disposed) return
      const dtMs = Math.max(1, Math.min(64, now - last))
      if (dtMs >= 24) {
        last = now
        let targetKick = 0
        let targetEnergy = 0
        let targetVocal = 0
        if (playing) {
          const wf = useWaveform.getState()
          const matched = wf.key === track.key
          const posMs = Math.max(0, engine.getPlaybackPositionMs())
          const dur = usePlayer.getState().duration || track.duration
          const sampled = sampleBeatAt(matched ? wf.beats : null, matched ? wf.peaks : null, dur, posMs)
          targetEnergy = sampled.energy
          targetKick = sampled.kick < 0.05 ? 0 : Math.min(1, sampled.kick)
          targetVocal = matched && wf.vocal?.length ? sampleVocalEnvelopeAt(wf.vocal, posMs) : sampled.energy * 0.55
        }
        stepBeatEnvelope(env, targetKick, targetEnergy, dtMs, targetVocal)
        el.style.setProperty('--yt-kick', env.kick.toFixed(3))
        el.style.setProperty('--yt-vocal', (env.vocal ?? 0).toFixed(3))
      }
      if (playing || env.kick > 0.003 || (env.vocal ?? 0) > 0.003) {
        raf = requestAnimationFrame(tick)
      }
    }
    raf = requestAnimationFrame(tick)
    return () => {
      disposed = true
      cancelAnimationFrame(raf)
      el.style.setProperty('--yt-kick', '0')
      el.style.setProperty('--yt-vocal', '0')
    }
  }, [playing, reactive, activeVisible, fullscreen, track.key, track.duration])

  const toggleCinemaFullscreen = useCallback(() => {
    setMenuOpen(false)
    void useUi.getState().toggleFullscreen()
  }, [])

  const toggleTheaterMode = useCallback(() => {
    setMenuOpen(false)
    const ui = useUi.getState()
    if (ui.fullscreen) {
      ui.setVideoTheater(true)
      void ui.setFullscreen(false)
    } else {
      ui.toggleVideoTheater()
    }
  }, [])

  const toggleCaptions = useCallback(() => {
    if (!captionTracks.length) return
    setCaptionsOn((prevOn) => {
      const nextOn = !prevOn
      saveBoolStorage(CAPTIONS_ON_STORAGE_KEY, nextOn)
      return nextOn
    })
  }, [captionTracks.length])

  const selectQuality = (pref: YtQualityPreference) => {
    setQualityPref(pref)
    saveQualityPref(pref)
    if (useYtLocal.getState().audioOnly) {
      useYtLocal.getState().setAudioOnly(false)
    }
    setMenuOpen(false)
    setMenuScreen('main')
  }

  const selectSpeed = (rate: number) => {
    engine.setPlaybackRate(rate)
    setPlaybackRateState(engine.playbackRate)
    if (videoRef.current) {
      videoRef.current.defaultPlaybackRate = engine.playbackRate
      videoRef.current.playbackRate = engine.playbackRate
    }
    setMenuOpen(false)
    setMenuScreen('main')
  }

  const toggleZoomFill = () => {
    setZoomFill((prevFill) => {
      const nextFill = !prevFill
      saveBoolStorage(ZOOM_FILL_STORAGE_KEY, nextFill)
      return nextFill
    })
  }

  // Keyboard shortcuts: `T`/`Е` for Theater, `F`/`А` for Fullscreen, `C`/`С` for Captions, `M`/`Ь` for Mute
  useEffect(() => {
    if (!nowPlaying) return
    const onKey = (e: KeyboardEvent) => {
      const sheet = stageRef.current?.closest('[aria-modal="true"]') ?? null
      if (typeof document !== 'undefined') {
        const modals = Array.from(document.querySelectorAll('[aria-modal="true"]'))
        if (modals.some((el) => el !== sheet && !(el instanceof HTMLElement && el.inert))) return
      }
      const target = e.target as HTMLElement | null
      const overlay = target?.closest('[role="dialog"], [aria-modal="true"], [role="menu"], [role="listbox"]') ?? null
      if (overlay && overlay !== sheet) return
      const action = resolveVideoStageKeyAction({
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        defaultPrevented: e.defaultPrevented,
        target: target ? { tagName: target.tagName, isContentEditable: target.isContentEditable } : null,
      })
      if (action === 'fullscreen') {
        e.preventDefault()
        toggleCinemaFullscreen()
      } else if (action === 'theater') {
        e.preventDefault()
        toggleTheaterMode()
      } else if (action === 'captions') {
        e.preventDefault()
        toggleCaptions()
      } else if (action === 'mute') {
        e.preventDefault()
        toggleMute()
      } else if (action === 'audio-only') {
        e.preventDefault()
        useYtLocal.getState().toggleAudioOnly()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [nowPlaying, toggleCinemaFullscreen, toggleTheaterMode, toggleCaptions, toggleMute])

  // Auto-hide HUD in fullscreen after 2.4s of pointer stillness (unless settings menu or equalizer is open)
  const bumpActivity = useCallback(() => {
    setIdle(false)
    if (idleTimer.current) window.clearTimeout(idleTimer.current)
    if (fullscreen && playing && !menuOpen && !eqOpen) {
      idleTimer.current = window.setTimeout(() => setIdle(true), 2400)
    }
  }, [fullscreen, playing, menuOpen, eqOpen])

  useEffect(() => {
    bumpActivity()
    return () => {
      if (idleTimer.current) window.clearTimeout(idleTimer.current)
    }
  }, [fullscreen, playing, menuOpen, eqOpen, bumpActivity])

  const effectiveAspect = zoomFill ? Math.max(naturalAspect, 2.35) : naturalAspect

  const stageStyle = useMemo(() => {
    const vars: Record<string, string> = {
      '--vid-ar': effectiveAspect.toFixed(4),
    }
    if (colors) {
      vars['--yt-c1'] = colors[0]
      vars['--yt-c2'] = colors[1]
      vars['--yt-c3'] = colors[2]
    }
    return vars as CSSProperties
  }, [colors, effectiveAspect])

  const hasCaptions = captionTracks.length > 0
  const theaterLabel = videoTheater && !fullscreen ? 'Обычный режим' : 'Широкий экран'
  const fsLabel = fullscreen ? 'Обычный экран' : 'Во весь экран'

  const settingsMenuNode = menuOpen && (
    <div
      className={s.settingsPopover}
      role="dialog"
      aria-label="Настройки видео"
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {menuScreen === 'main' && (
        <div className={s.menuList}>
          <button
            type="button"
            className={s.menuRow}
            role="menuitemcheckbox"
            aria-checked={ambientBg}
            onClick={() => updateLyrics({ ambientBg: !ambientBg })}
          >
            <span className={s.menuRowLeft}>
              <Sparkles size={16} className={s.menuRowIcon} />
              <span>Профессиональное освещение</span>
            </span>
            <span className={s.switchPill} data-on={ambientBg || undefined}>
              <span className={s.switchThumb} />
            </span>
          </button>

          <button
            type="button"
            className={s.menuRow}
            role="menuitemcheckbox"
            aria-checked={audioOnly}
            onClick={() => useYtLocal.getState().toggleAudioOnly()}
          >
            <span className={s.menuRowLeft}>
              <Headphones size={16} className={s.menuRowIcon} />
              <span>Только звук</span>
            </span>
            <span className={s.switchPill} data-on={audioOnly || undefined}>
              <span className={s.switchThumb} />
            </span>
          </button>

          <button
            type="button"
            className={s.menuRow}
            role="menuitemcheckbox"
            aria-checked={zoomFill}
            onClick={toggleZoomFill}
          >
            <span className={s.menuRowLeft}>
              <IconTheaterMode active={zoomFill} />
              <span>Без полей (21:9)</span>
            </span>
            <span className={s.switchPill} data-on={zoomFill || undefined}>
              <span className={s.switchThumb} />
            </span>
          </button>

          {hasCaptions && (
            <button
              type="button"
              className={s.menuRow}
              onClick={() => setMenuScreen('captions')}
            >
              <span className={s.menuRowLeft}>
                <Subtitles size={16} className={s.menuRowIcon} />
                <span>Субтитры</span>
              </span>
              <span className={s.menuRowRight}>
                <span className={s.menuRowValue}>
                  {captionsOn && activeCaptionTrack ? activeCaptionTrack.name : 'Выкл'}
                </span>
                <ChevronRight size={15} />
              </span>
            </button>
          )}

          <button
            type="button"
            className={s.menuRow}
            onClick={() => setMenuScreen('speed')}
          >
            <span className={s.menuRowLeft}>
              <Gauge size={16} className={s.menuRowIcon} />
              <span>Скорость воспроизведения</span>
            </span>
            <span className={s.menuRowRight}>
              <span className={s.menuRowValue}>{formatPlaybackSpeedLabel(playbackRate)}</span>
              <ChevronRight size={15} />
            </span>
          </button>

          <button
            type="button"
            className={s.menuRow}
            onClick={() => setMenuScreen('quality')}
          >
            <span className={s.menuRowLeft}>
              <SlidersHorizontal size={16} className={s.menuRowIcon} />
              <span>Качество</span>
            </span>
            <span className={s.menuRowRight}>
              <span className={s.menuRowValue}>{audioOnly ? 'Только звук' : activeFormat.summaryLabel}</span>
              <ChevronRight size={15} />
            </span>
          </button>
        </div>
      )}

      {menuScreen === 'speed' && (
        <div className={s.menuList}>
          <button type="button" className={s.menuBack} onClick={() => setMenuScreen('main')}>
            <ChevronLeft size={16} />
            <span>Скорость воспроизведения</span>
          </button>
          {PLAYBACK_SPEED_OPTIONS.map((rate) => {
            const selected = Math.abs(playbackRate - rate) < 0.005
            return (
              <button
                key={rate}
                type="button"
                className={s.menuOption}
                data-selected={selected || undefined}
                onClick={() => selectSpeed(rate)}
              >
                <span className={s.menuCheckSlot}>{selected && <Check size={15} strokeWidth={2.4} />}</span>
                <span>{formatPlaybackSpeedLabel(rate)}</span>
              </button>
            )
          })}
        </div>
      )}

      {menuScreen === 'quality' && (
        <div className={s.menuList}>
          <button type="button" className={s.menuBack} onClick={() => setMenuScreen('main')}>
            <ChevronLeft size={16} />
            <span>Качество</span>
          </button>
          {videoFormats.map((fmt) => {
            const selected = qualityPref === fmt.height
            const tag = fmt.height >= 2160 ? '4K' : fmt.height >= 720 ? 'HD' : null
            return (
              <button
                key={fmt.qualityLabel}
                type="button"
                className={s.menuOption}
                data-selected={selected || undefined}
                onClick={() => selectQuality(fmt.height)}
              >
                <span className={s.menuCheckSlot}>{selected && <Check size={15} strokeWidth={2.4} />}</span>
                <span>{fmt.qualityLabel}</span>
                {tag && <span className={s.qualityInlineTag}>{tag}</span>}
              </button>
            )
          })}
          <button
            type="button"
            className={s.menuOption}
            data-selected={qualityPref === 'auto' || undefined}
            onClick={() => selectQuality('auto')}
          >
            <span className={s.menuCheckSlot}>{qualityPref === 'auto' && <Check size={15} strokeWidth={2.4} />}</span>
            <span>
              Автонастройка{meta?.videoQuality ? ` (${meta.videoQuality})` : ''}
            </span>
          </button>
        </div>
      )}

      {menuScreen === 'captions' && (
        <div className={s.menuList}>
          <button type="button" className={s.menuBack} onClick={() => setMenuScreen('main')}>
            <ChevronLeft size={16} />
            <span>Субтитры</span>
          </button>
          <button
            type="button"
            className={s.menuOption}
            data-selected={!captionsOn || undefined}
            onClick={() => {
              setCaptionsOn(false)
              saveBoolStorage(CAPTIONS_ON_STORAGE_KEY, false)
              setMenuOpen(false)
              setMenuScreen('main')
            }}
          >
            <span className={s.menuCheckSlot}>{!captionsOn && <Check size={15} strokeWidth={2.4} />}</span>
            <span>Выкл</span>
          </button>
          {captionTracks.map((ct) => {
            const selected = captionsOn && activeCaptionTrack?.baseUrl === ct.baseUrl
            return (
              <button
                key={ct.baseUrl}
                type="button"
                className={s.menuOption}
                data-selected={selected || undefined}
                onClick={() => {
                  setPreferredCaptionLang(ct.languageCode)
                  saveCaptionLang(ct.languageCode)
                  setCaptionsOn(true)
                  saveBoolStorage(CAPTIONS_ON_STORAGE_KEY, true)
                  setMenuOpen(false)
                  setMenuScreen('main')
                }}
              >
                <span className={s.menuCheckSlot}>{selected && <Check size={15} strokeWidth={2.4} />}</span>
                <span className="truncate">{ct.name}</span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )

  const rightModeButtons = (
    <div ref={menuWrapRef} className={s.hudActions}>
      {settingsMenuNode}
      <button
        type="button"
        className={s.modeIconBtn}
        data-active={audioOnly || undefined}
        onClick={() => {
          setMenuOpen(false)
          useYtLocal.getState().toggleAudioOnly()
        }}
        aria-label={audioOnly ? 'Включить видео' : 'Только звук'}
        aria-pressed={audioOnly}
      >
        <Headphones size={18} strokeWidth={1.9} />
        {!menuOpen && !eqOpen && (
          <span className={s.modeTip} aria-hidden="true">
            {audioOnly ? 'Включить видео' : 'Только звук'} <kbd className={s.kbd}>A</kbd>
          </span>
        )}
      </button>
      <button
        type="button"
        data-eq-trigger="true"
        className={s.modeIconBtn}
        data-active={eqOpen || eqActive || undefined}
        onClick={(e) => {
          setMenuOpen(false)
          const r = e.currentTarget.getBoundingClientRect()
          useEqualizer.getState().togglePopover({ left: r.left, top: r.top, right: r.right, bottom: r.bottom })
        }}
        aria-label="Эквалайзер"
        aria-pressed={eqOpen || eqActive}
      >
        <IconEqualizer size={19} />
        {!menuOpen && !eqOpen && (
          <span className={s.modeTip} aria-hidden="true">
            Эквалайзер <kbd className={s.kbd}>E</kbd>
          </span>
        )}
      </button>

      <button
        type="button"
        className={s.modeIconBtn}
        data-active={(captionsOn && hasCaptions) || undefined}
        disabled={!hasCaptions}
        onClick={toggleCaptions}
        aria-label={hasCaptions ? 'Субтитры' : 'Субтитры недоступны'}
        aria-pressed={captionsOn && hasCaptions}
      >
        <IconCaptionsBox active={captionsOn && hasCaptions} />
        <span className={s.modeTip} aria-hidden="true">
          {hasCaptions ? (
            <>
              Субтитры <kbd className={s.kbd}>C</kbd>
            </>
          ) : (
            'Субтитры недоступны'
          )}
        </span>
      </button>

      <button
        type="button"
        className={s.modeIconBtn}
        data-active={menuOpen || undefined}
        onClick={() => {
          setMenuOpen((o) => {
            const nextOpen = !o
            if (nextOpen) setMenuScreen('main')
            return nextOpen
          })
        }}
        aria-label="Настройки"
        aria-expanded={menuOpen}
      >
        <IconSettingsGear />
        {!audioOnly && activeFormat.badge && <span className={s.gearBadge}>{activeFormat.badge}</span>}
        {!menuOpen && (
          <span className={s.modeTip} aria-hidden="true">
            Настройки
          </span>
        )}
      </button>

      <button
        type="button"
        className={s.modeIconBtn}
        data-active={(videoTheater && !fullscreen) || undefined}
        onClick={toggleTheaterMode}
        aria-label={theaterLabel}
        aria-pressed={videoTheater && !fullscreen}
      >
        <IconTheaterMode active={videoTheater && !fullscreen} />
        {!menuOpen && (
          <span className={s.modeTip} aria-hidden="true">
            {theaterLabel} <kbd className={s.kbd}>T</kbd>
          </span>
        )}
      </button>

      <button
        type="button"
        className={s.modeIconBtn}
        onClick={toggleCinemaFullscreen}
        aria-label={fsLabel}
      >
        <IconCinemaExpand exit={fullscreen} />
        {!menuOpen && (
          <span className={s.modeTip} aria-hidden="true">
            {fsLabel} <kbd className={s.kbd}>F</kbd>
          </span>
        )}
      </button>
    </div>
  )

  const videoContent = (
    <div className={s.mediaViewport} data-zoom-fill={zoomFill || undefined} data-audio-only={audioOnly || undefined}>
      <img
        className={s.poster}
        src={posterSrc}
        alt=""
        data-hidden={videoReady || undefined}
        referrerPolicy="no-referrer"
        onError={() => {
          if (audioOnly && !hdPosterFailed) setHdPosterFailed(true)
        }}
      />
      {audioOnly && (
        <button
          type="button"
          className={s.audioOnlyBadge}
          title="Видеопоток отключён для экономии ресурсов — нажмите, чтобы включить видео"
          onClick={(e) => {
            e.stopPropagation()
            useYtLocal.getState().setAudioOnly(false)
          }}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <Headphones size={13} strokeWidth={2.2} />
          <span>Только звук</span>
        </button>
      )}
      {videoUrl && (
        <video
          ref={videoRef}
          className={s.video}
          src={videoUrl}
          muted
          playsInline
          preload="auto"
          data-ready={videoReady || undefined}
          onLoadedMetadata={(e) => {
            const v = e.currentTarget
            if (v.videoWidth > 0 && v.videoHeight > 0) {
              const ratio = Math.min(3.2, Math.max(0.55, v.videoWidth / v.videoHeight))
              setNaturalAspect(ratio)
            }
          }}
          onLoadedData={() => {
            setVideoReady(true)
            const v = videoRef.current
            if (v) {
              v.defaultPlaybackRate = engine.playbackRate
              v.playbackRate = engine.playbackRate
              try {
                v.currentTime = engine.position
              } catch {
                /* ignore */
              }
              if (playing && useUi.getState().nowPlaying) void v.play().catch(() => {})
            }
          }}
          onCanPlay={() => setVideoReady(true)}
        />
      )}
    </div>
  )

  const displayVolume = muted ? 0 : volume

  return (
    <div
      ref={stageRef}
      className={s.videoStage}
      style={stageStyle}
      data-reactive={ambientBg && !lowPower && !fullscreen ? 'true' : 'false'}
      data-theater={(!fullscreen && videoTheater) || undefined}
      data-fullscreen={fullscreen || undefined}
    >
      <div className={s.ambilight} aria-hidden="true" />
      <div
        className={s.screen}
        data-fullscreen={fullscreen || undefined}
        data-idle={(fullscreen && idle && !menuOpen && !eqOpen) || undefined}
        data-menu-open={menuOpen || undefined}
        onPointerMove={fullscreen ? bumpActivity : undefined}
        onPointerDown={fullscreen ? bumpActivity : undefined}
        onClick={toggle}
        onDoubleClick={(e) => {
          e.stopPropagation()
          toggleCinemaFullscreen()
        }}
      >
        {videoContent}

        {activeCaptionText && (
          <div className={s.captionWrap} data-fullscreen={fullscreen || undefined}>
            <span className={s.captionBox}>{activeCaptionText}</span>
          </div>
        )}

        {fullscreen ? (
          <>
            <div className={s.cinemaTop} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
              <div className={s.cinemaTitleBlock}>
                <div className={`${s.cinemaTitle} truncate`}>{track.title}</div>
                <div className={`${s.cinemaSub} truncate`}>{track.artist}</div>
              </div>
            </div>

            <div className={s.cinemaBar} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
              <Slider
                size="sm"
                label="Позиция видео"
                value={duration > 0 ? Math.min(1, position / duration) : 0}
                onChange={(v) => seek(v * duration)}
                onCommit={(v) => seek(v * duration)}
              />
              <div className={s.cinemaBottomRow}>
                <div className={s.cinemaTransport}>
                  <IconButton size={38} plain label="Предыдущее" onClick={() => prev()}>
                    <IconBackward size={24} />
                  </IconButton>
                  <IconButton size={44} plain label={playing ? 'Пауза' : 'Играть'} onClick={toggle}>
                    {isLoading ? <Spinner size={22} /> : playing ? <IconPause size={30} /> : <IconPlay size={30} />}
                  </IconButton>
                  <IconButton size={38} plain label="Следующее" onClick={() => next(true)}>
                    <IconForward size={24} />
                  </IconButton>

                  <div
                    className={s.cinemaVolume}
                    onWheel={(e) => {
                      e.stopPropagation()
                      const nextVol = Math.max(
                        0,
                        Math.min(1, Math.round((displayVolume + (e.deltaY < 0 ? 0.05 : -0.05)) * 100) / 100),
                      )
                      setVolume(nextVol)
                    }}
                  >
                    <IconButton
                      size={36}
                      plain
                      label={muted || volume === 0 ? 'Включить звук (M)' : 'Выключить звук (M)'}
                      onClick={toggleMute}
                    >
                      <IconSpeaker size={20} level={speakerLevel(volume, muted)} />
                    </IconButton>
                    <div className={s.cinemaVolumeSlider}>
                      <Slider
                        size="sm"
                        label="Громкость"
                        value={displayVolume}
                        wheelStep={0.05}
                        valueText={(v) => `${Math.round(v * 100)}%`}
                        onChange={setVolume}
                        onCommit={setVolume}
                      />
                    </div>
                  </div>

                  <span className={s.cinemaTime}>
                    {formatTime(position)} / {formatTime(duration)}
                  </span>
                </div>
                {rightModeButtons}
              </div>
            </div>
          </>
        ) : (
          <div
            className={s.hudBottom}
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            {rightModeButtons}
          </div>
        )}
      </div>
    </div>
  )
}
