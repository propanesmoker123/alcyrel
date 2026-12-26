import { useQuery } from '@tanstack/react-query'
import { Captions, ChevronDown, ListMusic, X } from 'lucide-react'
import { motion } from 'motion/react'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { Artwork } from '../components/Artwork'
import { IconButton, PlaybackLoader } from '../components/controls'
import { DockTool } from '../components/DockTool'
import { EqualizerButton } from '../components/EqualizerPopover'
import {
  IconBackward,
  IconForward,
  IconLyrics,
  IconMore,
  IconPause,
  IconPlay,
  IconQueue,
  IconRepeat,
  IconShuffle,
  IconSpeaker,
} from '../components/Icons'
import { Slider } from '../components/Slider'
import { NowPlayingBackdrop } from '../components/Wallpaper'
import { WaveComments } from '../components/WaveComments'
import { PlayerTimeline } from './PlayerTimeline'
import { PlaybackWaves } from './PlaybackWaves'
import { CoverVisualizer } from './CoverVisualizer'
import { PlayerGuide } from './PlayerGuide'
import { artworkPalette, toCss } from '../lib/color'
import { choiceIndex } from '../lib/choiceNavigation'
import { selectedParticleStyle, useSettings, type QueueEffect } from '../lib/settings'
import { useSongRoll, type Concrete } from '../lib/effectChoice'
import { useWindowVisibility } from '../lib/windowVisibility'
import { sampleBeatAt, sampleVocalEnvelopeAt, stepBeatEnvelope } from '../lyrics/beats'
import { lyricsQueryKey } from '../lyrics/cache'
import { analysisFor, resolveParticleStyle } from '../lyrics/effects'
import { ParticlesCanvas } from '../lyrics/ParticlesCanvas'
import { LyricsStudio } from '../lyrics/LyricsStudio'
import { useLyricsStill } from '../lyrics/useLyricsStill'
import { createSceneBudget } from '../lyrics/sceneBudget'
import { engine } from '../player/engine'
import { computeYtEqDockLayout, isYtWebviewEqDocked, useEqualizer } from '../player/equalizer'
import { isEngineAttachedTo, usePlayer } from '../player/store'
import { useWaveform } from '../player/waveformStore'
import { useControlledBy } from '../together/TogetherControls'
import { serviceOf, type Track } from '../vk/models'
import { extractVideoId } from '../youtube/api'
import { useYtLocal } from '../youtube/localStore'
import { useYtStreamMeta } from '../youtube/streamCache'
import { YouTubeVideoStage } from '../youtube/YouTubeVideoStage'
import { CoverViewer } from './CoverViewer'
import { DrawerTransport } from './DrawerTransport'
import { ArtworkOnly } from './galleryState'
import { playerSheetMotion, useCoverEntrance, usePlayerFocus } from './usePlayerPresentation'
import { AlbumAddButton, HeartButton, SoundCloudTrackLink } from '../components/TrackButtons'
import s from './NowPlaying.module.css'
import { artistRoute, useRouter } from './router'
import { WindowControls } from './Titlebar'
import { LyricsPanel, QueuePanel } from './SidePanels'
import { QueueEffectPicker } from './QueueEffects'
import { copyTrackName, openTrackMenu } from './trackActions'
import { useUi, type NowPlayingTab } from './ui'
import { findLyrics } from './lyrics'

function BigScrubber({ compact = false, hidden, covered }: { compact?: boolean; hidden: boolean; covered: boolean }) {
  const visible = useWindowVisibility(w => w.visible)
  const playing = usePlayer(p => p.isPlaying)
  // The timeline stays mounted behind a gallery, compact drawer, or minimized
  // window so its A–B timer keeps working without faking position = 0.
  const watch = !hidden && visible && (!covered || !playing)
  const position = usePlayer(p => watch ? p.position : null) ?? usePlayer.getState().position
  const duration = usePlayer((p) => p.duration || p.current?.duration || 0)
  const buffered = usePlayer(p => watch ? p.buffered : null) ?? usePlayer.getState().buffered
  const seek = usePlayer((p) => p.seek)
  const current = usePlayer((p) => p.current)
  const trackKey = current?.key
  const ytVideoId = current && serviceOf(current) === 'youtube' ? extractVideoId(current) : null
  const chapters = useYtStreamMeta((st) => (ytVideoId ? st.byVideoId[ytVideoId]?.chapters : undefined))
  const controlledBy = useControlledBy()
  const occurrence = usePlayer(p => p.queue?.order[p.queue.pos])
  const remote = usePlayer(p => Boolean(p.remoteName))
  const open = useUi(u => u.nowPlaying)
  const sameTrack = () => {
    const live = usePlayer.getState()
    if (controlledBy || !useUi.getState().nowPlaying) return null
    if (!trackKey || live.current?.key !== trackKey || live.queue?.order[live.queue.pos] !== occurrence) return null
    return live
  }
  const commit = (seconds: number) => {
    const live = sameTrack()
    if (!live) return
    const length = live.duration || live.current?.duration || 0
    if (Number.isFinite(length) && length > 0) seek(Math.min(length, seconds))
  }
  // Passage repeat belongs only to a seekable track on this player's audio
  // clock. Never send a repeating sequence of commands to another device.
  const canRepeat = current && !compact && !remote && !current.isLive && current.playable !== false &&
    serviceOf(current) !== 'spotify' && !engine.isRemoteClock && isEngineAttachedTo(current.key)
  const read = () => {
    const live = sameTrack()
    if (!live?.current || live.remoteName || live.current.isLive || live.current.playable === false ||
        serviceOf(live.current) === 'spotify' || engine.isRemoteClock || !isEngineAttachedTo(live.current.key)) return null
    const running = Boolean(live.isPlaying && engine.playing && !live.isLoading)
    const time = running ? engine.getPlaybackPositionMs() / 1000 : live.position
    return Number.isFinite(time) ? { time, running, serial: engine.seekSerial } : null
  }
  return (
    <div className={s.bigWave} data-player-wave="" data-compact={compact || undefined}>
      {!compact && <WaveComments size={26} />}
      <PlayerTimeline trackKey={trackKey} occurrence={occurrence} compact={compact}
        position={position} duration={duration} buffered={buffered} chapters={chapters}
        disabled={!!controlledBy || !open} covered={covered} onSeek={commit}
        passage={canRepeat ? { playing, read } : undefined}
      />
    </div>
  )
}

/** Keep frequent fader updates out of the cover, queue and lyrics trees. */
function PlayerVolume() {
  const volume = usePlayer(p => p.volume)
  const muted = usePlayer(p => p.muted)
  const { toggleMute, setVolume } = usePlayer.getState()
  const heard = muted ? 0 : volume
  const label = muted || !volume ? 'Включить звук' : 'Выключить звук'
  const percent = Math.round(heard * 100) + '%'
  return (
    <div className={s.volumeControl}>
      <IconButton size={32} plain active={muted} label={label} title={label}
        onClick={toggleMute}>
        <IconSpeaker size={20} level={!heard ? 0 : heard < .34 ? 1 : heard < .67 ? 2 : 3} />
      </IconButton>
      <Slider className={s.fader} size="sm" label="Громкость" value={heard} wheelStep={.05}
        valueText={value => Math.round(value * 100) + '%'} onChange={setVolume} onCommit={setVolume} />
      <span className={s.level} aria-hidden>{percent}</span>
    </div>
  )
}

function useCoverColors(paletteSrc: string | undefined) {
  const [haloColors, setHaloColors] = useState<{ url: string; colors: string[] | null } | null>(null)

  useEffect(() => {
    if (!paletteSrc) {
      setHaloColors(null)
      return
    }
    let alive = true
    void artworkPalette(paletteSrc).then((pal) => {
      if (!alive) return
      setHaloColors({
        url: paletteSrc,
        colors: pal ? pal.slice(0, 3).map(toCss) : null,
      })
    })
    return () => {
      alive = false
    }
  }, [paletteSrc])

  return useMemo(() => {
    const colors = paletteSrc && haloColors?.url === paletteSrc ? haloColors.colors : null
    if (!colors) return undefined
    return {
      '--art-c1': colors[0],
      '--art-c2': colors[1],
      '--art-c3': colors[2],
    } as CSSProperties
  }, [paletteSrc, haloColors])
}

/** The big cover with an adaptive color backlight and subtle beat-reactive breath. */
function CoverArt({ track, playing, sheetOpen, fromCover, viewing, focusScene, stageStyle, expand }: {
  track: Track
  playing: boolean
  sheetOpen: boolean
  fromCover: boolean
  viewing: boolean
  focusScene: boolean
  stageStyle?: CSSProperties
  expand: () => void
}) {
  const reduced = useLyricsStill()
  const visible = useWindowVisibility((x) => x.visible)
  const activeVisible = visible && sheetOpen && !viewing
  const ambientBg = useSettings((st) => st.lyrics.ambientBg)
  const effectsOn = useSettings((st) => st.lyrics.effects)
  const lowPower = useSettings((st) => st.lowPower)
  const big = track.cover?.l || track.cover?.m || track.cover?.s
  const stageRef = useCoverEntrance(sheetOpen, fromCover && !!big && !reduced)
  const effect = useSettings(st => st.coverEffect)
  const loading = usePlayer(st => st.isLoading)
  const reactive = effect === 'off' && ambientBg && effectsOn && !reduced && !focusScene

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    if (!reactive || !activeVisible || !playing) {
      el.style.setProperty('--art-kick', '0')
      el.style.setProperty('--art-vocal', '0')
      return
    }
    const env = { kick: 0, energy: 0, vocal: 0 }
    let lastKick = '', lastVocal = ''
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
          targetVocal = matched && wf.vocal?.length ? sampleVocalEnvelopeAt(wf.vocal, posMs) : sampled.energy * 0.6
        }
        stepBeatEnvelope(env, targetKick, targetEnergy, dtMs, targetVocal)
        const kick = env.kick.toFixed(3), vocal = (env.vocal ?? 0).toFixed(3)
        if (kick !== lastKick) el.style.setProperty('--art-kick', kick)
        if (vocal !== lastVocal) el.style.setProperty('--art-vocal', vocal)
        lastKick = kick
        lastVocal = vocal
      }
      if (playing || env.kick > 0.003 || (env.vocal ?? 0) > 0.003) {
        raf = requestAnimationFrame(tick)
      }
    }
    raf = requestAnimationFrame(tick)
    return () => {
      disposed = true
      cancelAnimationFrame(raf)
      el.style.setProperty('--art-kick', '0')
      el.style.setProperty('--art-vocal', '0')
    }
  }, [playing, reactive, activeVisible, track.key, track.duration])

  return (
    <div
      ref={stageRef}
      className={s.artStage}
      style={stageStyle}
      data-reactive={ambientBg && !lowPower ? 'true' : 'false'}
      data-depth={activeVisible && effectsOn && !reduced && !lowPower || undefined}
    >
      <div className={s.artHalo} aria-hidden="true" />
      <motion.button
        type="button"
        className={s.artFrame}
        data-effect={effect === 'off' ? undefined : effect}
        aria-label="Открыть обложку"
        disabled={!big}
        data-open-art="" data-player-command="cover"
        aria-haspopup="dialog"
        onClick={expand}
        animate={{ scale: reduced || playing ? 1 : 0.965 }}
        transition={{ duration: reduced ? 0 : 0.18, ease: [0.22, 1, 0.36, 1] }}
      >
        <CoverVisualizer mode={effect} trackKey={track.key} active={activeVisible && playing && !loading} palette={stageStyle}>
          <div className={s.artInner}>
            <Artwork crossfade src={big} size="100%" radius={14} seed={track.key} />
          </div>
        </CoverVisualizer>
      </motion.button>
    </div>
  )
}

const panels = [
  { value: 'queue', label: 'Очередь', Glyph: ListMusic },
  { value: 'lyrics', label: 'Текст', Glyph: Captions },
] as const

function PlayerTabs({ id, tab, select }: { id: string; tab: NowPlayingTab; select: (next: NowPlayingTab) => void }) {
  return (
    <div role="tablist" aria-label="Панели плеера" className={s.panelTabs} data-selected={tab}
      onKeyDown={event => {
        if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        const index = choiceIndex(event.key, panels.findIndex(p => p.value === tab), panels.length)
        if (index === null) return
        event.preventDefault()
        event.stopPropagation()
        const next = panels[index].value
        if (next !== tab) select(next)
        event.currentTarget.querySelectorAll('button')[index]?.focus({ preventScroll: true })
      }}>
      {panels.map(({ value, label, Glyph }) => (
        <button key={value} type="button" role="tab" id={id + '-' + value} aria-controls={id}
          tabIndex={value === tab ? 0 : -1} aria-selected={value === tab}
          onClick={() => { if (value !== tab) select(value) }}>
          <Glyph size={15} strokeWidth={1.9} aria-hidden />{label}
        </button>
      ))}
    </div>
  )
}

export function NowPlaying() {
  const panelId = useId()
  const open = useUi((u) => u.nowPlaying)
  const [sheetHidden, setSheetHidden] = useState(!open)
  if (open && sheetHidden) setSheetHidden(false)
  const tab = useUi((u) => u.tab)
  const current = usePlayer((p) => p.current)
  const isPlaying = usePlayer((p) => p.isPlaying)
  const isLoading = usePlayer((p) => p.isLoading)
  const shuffle = usePlayer((p) => p.shuffle)
  const repeat = usePlayer((p) => p.repeat)
  const remoteName = usePlayer((p) => p.remoteName)
  const { toggle, next, prev, toggleShuffle, cycleRepeat } = usePlayer.getState()
  const controlledBy = useControlledBy()
  const push = useRouter((r) => r.push)
  const particleStyle = useSettings(st => selectedParticleStyle(st.lyrics))
  const ambientBgOn = useSettings((st) => !st.lowPower && st.lyrics.ambientBg)
  const fullscreen = useUi((u) => u.fullscreen)
  const videoTheater = useUi((u) => u.videoTheater)
  const sideOpen = useUi((u) => u.sideOpen)
  const setSideOpen = useUi.getState().setSideOpen
  const reduced = useLyricsStill()
  const [coverOpen, setCoverOpen] = useState(false)
  const closeCover = useCallback(() => setCoverOpen(false), [])
  const returnFromCover = useRef(false)
  const isYouTube = current ? serviceOf(current) === 'youtube' : false
  const isVideoTheater = isYouTube && videoTheater && !fullscreen
  const eqOpen = useEqualizer((e) => e.popoverOpen)
  const ytAudioOnly = useYtLocal((y) => y.audioOnly)
  const ytVideoId = isYouTube && current ? extractVideoId(current) : null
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
    eqOpen,
    nowPlaying: open,
    audioOnly: ytAudioOnly,
    currentService: current ? serviceOf(current) : null,
    currentUrl: current?.url,
    metaAudioUrl: ytMeta?.audioUrl,
    wasWebviewFallback: wasYtWebviewRef.current,
    isLoading,
  })
  const [viewportWidth, setViewportWidth] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 1240))
  useEffect(() => {
    if (!ytEqDocked || typeof window === 'undefined') return
    const onResize = () => setViewportWidth(window.innerWidth)
    onResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [ytEqDocked])
  const ytEqDockStyle = useMemo((): CSSProperties | undefined => {
    if (!ytEqDocked) return undefined
    const vw = typeof window !== 'undefined' ? window.innerWidth : viewportWidth
    const dock = computeYtEqDockLayout(vw)
    return { ['--yt-eq-reserve' as string]: `${dock.reserveRight}px` }
  }, [ytEqDocked, viewportWidth])
  const art = isYouTube ? undefined : current?.cover
  const fullCover = art?.l || art?.m || art?.s
  const coverStyle = useCoverColors(art?.m || fullCover)
  const viewing = coverOpen && open && !!fullCover
  // Protect the requested scene first. The ordinary player keeps its full
  // lighting on displays that can sustain it, regardless of viewport size.
  const monitorScene = open && !!current && !isYouTube && particleStyle !== 'off' && ambientBgOn && !reduced
  const sceneBudget = useMemo(createSceneBudget, [])
  const [steadyLight, setSteadyLight] = useState(false)
  const watchFrames = useCallback((time: number, pixels: number) => {
    const change = sceneBudget.sample(time, pixels)
    if (change !== null) setSteadyLight(change)
  }, [sceneBudget])
  useEffect(() => {
    if (monitorScene) return
    sceneBudget.reset()
    setSteadyLight(false)
  }, [monitorScene, sceneBudget])
  const focusScene = monitorScene && steadyLight
  const coverOccurrence = usePlayer(p => viewing ? p.queue?.order[p.queue.pos] : undefined)

  // Audio keeps both columns down to the native minimum (960px).
  // YouTube Theater keeps the compact bottom-right queue docked on all desktop widths (>=860px).
  const drawerQuery = isVideoTheater ? '(max-width: 859px)' : isYouTube ? '(max-width: 1080px)' : '(max-width: 899px)'
  const [drawer, setDrawer] = useState(() => window.matchMedia(drawerQuery).matches)
  useEffect(() => {
    const media = window.matchMedia(drawerQuery)
    const update = () => setDrawer(media.matches)
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [drawerQuery])
  // Keep the list in place as the sheet slides out. Focus and input still return immediately.
  const panelVisible = !sheetHidden && (sideOpen || !drawer) && !(isYouTube && fullscreen) && !ytEqDocked
  const miniPanel = !drawer && isVideoTheater
  const stageCovered = viewing || (drawer && panelVisible)
  const compactAudio = drawer && panelVisible && !isYouTube
  const sheetRef = usePlayerFocus(open && !!current, drawer && panelVisible && !viewing)
  useLayoutEffect(() => {
    if (viewing) {
      returnFromCover.current = true
      return
    }
    if (coverOpen) closeCover()
    if (!returnFromCover.current) return
    returnFromCover.current = false
    const sheet = sheetRef.current
    if (!sheet || !open) return
    const selector = drawer && panelVisible ? '[data-close-side]' : '[data-open-art]:not(:disabled)'
    const back = sheet.querySelector<HTMLElement>(selector) ?? sheet.querySelector<HTMLElement>('[data-collapse]')
    back?.focus({ preventScroll: true })
  }, [coverOpen, viewing, closeCover, open, drawer, panelVisible, sheetRef])

  const queueAuto = useSettings(st => st.queueEffect === 'auto')
  const [queueRoll, rollQueue] = useSongRoll<Concrete<QueueEffect>>(current?.key, queueAuto)

  const autoParticles = !reduced && particleStyle === 'auto'
  const lyricsQuery = useQuery({
    queryKey: lyricsQueryKey(current),
    queryFn: () => findLyrics(current!),
    enabled: !!current && open && autoParticles,
    staleTime: query => query.state.data ? Infinity : 30_000,
    gcTime: 3 * 60_000,
  })
  const autoMood = useMemo(
    () => (autoParticles && lyricsQuery.data?.lines?.length ? analysisFor(lyricsQuery.data.lines).mood : null),
    [autoParticles, lyricsQuery.data],
  )
  const particlePreset = particleStyle === 'off' ? 'off' : resolveParticleStyle(
    particleStyle,
    autoMood,
    Boolean(lyricsQuery.data?.instrumental),
    current?.key,
  )

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.repeat && !e.defaultPrevented) {
        const { fullscreen: isFs, sideOpen: isSideOpen } = useUi.getState()
        if (isFs) {
          e.preventDefault()
          void useUi.getState().setFullscreen(false)
        } else if (isSideOpen && window.matchMedia(drawerQuery).matches) {
          e.preventDefault()
          useUi.getState().setSideOpen(false)
        } else {
          useUi.getState().closeNowPlaying()
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, drawerQuery])

  const setTab = (t: NowPlayingTab) => useUi.getState().setTab(t)
  const toggleSide = (t: NowPlayingTab) => {
    if (drawer && sideOpen && tab === t) setSideOpen(false)
    else {
      setTab(t)
      setSideOpen(true)
    }
  }

  useEffect(() => {
    if (open && !current) useUi.getState().closeNowPlaying()
  }, [open, current])

  if (!current) return null

  return (
    <motion.section
      key="now-playing"
      ref={sheetRef}
      tabIndex={-1}
      role="dialog"
      aria-modal={open || undefined}
      data-now-playing=""
      className={s.sheet}
      data-closed={!open || undefined}
      data-hidden={(!open && sheetHidden) || undefined}
      data-focus-scene={focusScene || undefined}
      data-fullscreen={fullscreen || undefined}
      data-video-theater={isVideoTheater || undefined}
      aria-label="Сейчас играет"
      aria-hidden={!open || undefined}
      inert={!open || undefined}
      {...playerSheetMotion(open, reduced)}
      onAnimationComplete={() => {
        if (!useUi.getState().nowPlaying) setSheetHidden(true)
      }}
    >
      <NowPlayingBackdrop
        src={current.cover?.m || current.cover?.l || current.cover?.s}
        enabled={ambientBgOn}
        animated={!reduced}
        holdDrift={focusScene}
        active={!viewing && (open || !sheetHidden)}
      />
      <div className={s.scrim} />
      {particlePreset !== 'off' && <ParticlesCanvas
        mode="ambient"
        sampleFrame={monitorScene ? watchFrames : undefined}
        stylePreset={particlePreset}
        enabled={open && !reduced && !viewing}
        playing={isPlaying && open}
        interactive={open && !viewing && !(isYouTube && fullscreen)}
        trackKey={current.key}
        duration={current.duration}
        className={s.particles}
      />}
      {!(isYouTube && fullscreen) && (
        <div className={s.chrome} data-tauri-drag-region={fullscreen ? undefined : true}>
          <div className={s.chromeLeft}>
            <IconButton data-collapse label="Свернуть" onClick={() => useUi.getState().closeNowPlaying()}>
              <ChevronDown size={22} strokeWidth={2.2} />
            </IconButton>
            {open && !isYouTube && !compactAudio && !viewing && (
              <PlayerGuide trackKey={current.key} caption={[current.title, current.artist].filter(Boolean).join(' · ')}
                playing={isPlaying || isLoading} lyrics={tab === 'lyrics'}
                local={!controlledBy && !remoteName} />
            )}
          </div>
          <WindowControls />
        </div>
      )}

      <div
        className={s.layout}
        style={ytEqDockStyle}
        data-viewing={viewing || undefined}
        inert={viewing || undefined}
        data-video={isYouTube || undefined}
        data-video-theater={isVideoTheater || undefined}
        data-yt-eq-dock={ytEqDocked || undefined}
        data-fullscreen={fullscreen || undefined}
      >
        <div className={s.stage} data-player-stage data-behind-panel={compactAudio || undefined}>
          {isYouTube ? (
            <YouTubeVideoStage track={current} playing={isPlaying} />
          ) : (
            <CoverArt track={current} playing={isPlaying} sheetOpen={open} fromCover={!sideOpen}
              stageStyle={coverStyle} viewing={viewing || compactAudio} focusScene={focusScene} expand={() => setCoverOpen(true)} />
          )}

              <div className={s.controls}>
                {remoteName && <div className={s.remoteNote}>Играет на устройстве «{remoteName}»</div>}
                <div className={s.titleRow}>
                  <div className={s.titleBlock} key={current.key}>
                    <button type="button" className={`${s.title} ${s.copyTitle} truncate`} data-tip={`${current.title} — нажмите, чтобы скопировать`} onClick={() => copyTrackName(current)}>
                      {current.title}
                    </button>
                    <button
                      type="button"
                      className={`${s.artist} truncate`}
                      style={{ maxWidth: '100%' }}
                      onClick={() => {
                        useUi.getState().closeNowPlaying()
                        push(artistRoute(current))
                      }}
                    >
                      {current.artist}
                    </button>
                  </div>
                  <SoundCloudTrackLink className={s.roundBtn} track={current} size={34} iconSize={18} />
                  <HeartButton className={s.roundBtn} track={current} size={34} iconSize={17} />
                  <AlbumAddButton className={s.roundBtn} track={current} size={34} iconSize={18} />
                  <IconButton className={s.roundBtn} size={34} label="Ещё" onClick={(e) => openTrackMenu(e, current, { inNowPlaying: true })}>
                    <IconMore size={18} />
                  </IconButton>
                </div>

                <BigScrubber compact={isVideoTheater} hidden={sheetHidden} covered={stageCovered} />

                <div className={s.transport} data-transport>
                  {!isYouTube && !reduced && (
                    <PlaybackWaves trackKey={current.key} palette={coverStyle}
                      active={open && !stageCovered && isPlaying && !isLoading} />
                  )}
                  <IconButton size={40} plain active={shuffle} aria-pressed={shuffle} label="Перемешать"
                    title={shuffle ? 'Восстановить порядок' : 'Перемешать очередь'} onClick={toggleShuffle} disabled={!!controlledBy}>
                    <IconShuffle size={21} />
                  </IconButton>
                  <IconButton size={56} plain label="Предыдущий" onClick={() => prev()} disabled={!!controlledBy}>
                    <IconBackward size={36} />
                  </IconButton>
                  <IconButton className={s.big} size={64} plain data-player-command="toggle" label={isPlaying || isLoading ? 'Пауза' : 'Играть'} aria-busy={isLoading || undefined} onClick={toggle}>
                    {isLoading ? <PlaybackLoader size={30} /> : (
                      <span key={isPlaying ? 'pause' : 'play'} className={s.stateIcon}>
                        {isPlaying ? <IconPause size={46} /> : <IconPlay size={46} />}
                      </span>
                    )}
                  </IconButton>
                  <IconButton size={56} plain label="Следующий" onClick={() => next(true)} disabled={!!controlledBy}>
                    <IconForward size={36} />
                  </IconButton>
                  <IconButton size={40} plain active={repeat !== 'off'} aria-pressed={repeat !== 'off'} label="Повтор"
                    title={repeat === 'one' ? 'Повтор трека' : repeat === 'all' ? 'Повтор очереди' : 'Повтор выключен'} onClick={cycleRepeat} disabled={!!controlledBy}>
                    <IconRepeat size={21} one={repeat === 'one'} />
                  </IconButton>
                </div>

                <div className={s.volumeRow}>
                  <PlayerVolume />
                  <EqualizerButton plain />
                  {drawer && <>
                    <IconButton size={32} plain active={panelVisible && tab === 'lyrics'} label="Текст" onClick={() => toggleSide('lyrics')}>
                      <IconLyrics size={18} />
                    </IconButton>
                    <IconButton size={32} plain active={panelVisible && tab === 'queue'} label="Очередь" onClick={() => toggleSide('queue')}>
                      <IconQueue size={18} />
                    </IconButton>
                  </>}
                </div>
              </div>
            </div>

            {drawer && panelVisible && <div className={s.sideBackdrop} aria-hidden="true" onClick={() => setSideOpen(false)} />}
            <aside className={s.side} data-forced={sideOpen || undefined} data-mini-panel={miniPanel || undefined}>
              <div className={s.sideHeader} data-player-dock data-particle-shield>
                <PlayerTabs id={panelId} tab={tab} select={setTab} />
                {panelVisible && (
                  <div className={s.sceneTools} role="group" aria-label="Оформление">
                    <LyricsStudio key={tab} karaoke={tab === 'lyrics'} still={reduced} activePreset={particlePreset} />
                    {tab === 'queue' && <QueueEffectPicker trackKey={current.key} still={reduced} choice={queueRoll} roll={rollQueue} />}
                  </div>
                )}
                {drawer && <div className={s.sizeTools} role="group" aria-label="Размер панели">
                  <DockTool data-close-side label="Закрыть панель" onClick={() => setSideOpen(false)}>
                    <X size={17} aria-hidden />
                  </DockTool>
                </div>}
              </div>
              <div className={s.sidePanel} data-tab={tab} id={panelId} role="tabpanel" aria-labelledby={panelId + '-' + tab}>
                <ArtworkOnly.Provider value={viewing}>
                  {panelVisible && (tab === 'queue' ? <QueuePanel choice={queueRoll} compact={miniPanel} /> : <LyricsPanel />)}
                </ArtworkOnly.Provider>
              </div>
              {compactAudio && <DrawerTransport track={current} cover={fullCover}
                tint={ambientBgOn ? coverStyle : undefined} playing={isPlaying} loading={isLoading}
                locked={!!controlledBy} remote={!!remoteName} close={() => setSideOpen(false)}
                previous={() => prev()} toggle={toggle} next={() => next(true)} />}
            </aside>
          </div>
      {viewing && fullCover && <CoverViewer key={current.key + ':' + coverOccurrence} src={fullCover} title={current.title} artist={current.artist}
        tint={ambientBgOn ? coverStyle : undefined} alt={current.title + ' — ' + current.artist} onClose={closeCover} />}
    </motion.section>
  )
}
