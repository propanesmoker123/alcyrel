import { useQuery } from '@tanstack/react-query'
import { ChevronDown, Check, Maximize2, Minimize2, X } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Artwork } from '../components/Artwork'
import { IconButton, Segmented, Spinner } from '../components/controls'
import { EqualizerButton } from '../components/EqualizerPopover'
import {
  IconBackward,
  IconForward,
  IconFxBackdrop,
  IconFxBeat,
  IconFxParticles,
  IconFxWordSync,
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
import { WaveformScrubber } from '../components/Waveform'
import { artworkPalette, toCss } from '../lib/color'
import { formatTime } from '../lib/format'
import { PARTICLE_STYLES, PARTICLE_STYLE_META, useSettings, type ParticleStyle } from '../lib/settings'
import { useWindowVisibility } from '../lib/windowVisibility'
import { sampleBeatAt, sampleVocalEnvelopeAt, stepBeatEnvelope } from '../lyrics/beats'
import { analyzeLyricsOffline, resolveParticleStyle, type ConcreteParticleStyle } from '../lyrics/effects'
import { ParticlesCanvas } from '../lyrics/ParticlesCanvas'
import { engine } from '../player/engine'
import { usePlayer } from '../player/store'
import { useWaveform } from '../player/waveformStore'
import { useControlledBy } from '../together/TogetherControls'
import { serviceOf, type Track } from '../vk/models'
import { extractVideoId } from '../youtube/api'
import { useYtStreamMeta } from '../youtube/streamCache'
import { YouTubeVideoStage } from '../youtube/YouTubeVideoStage'
import { CoverViewer } from './CoverViewer'
import { findLyrics } from './lyrics'
import { AlbumAddButton, HeartButton, SoundCloudTrackLink } from '../components/TrackButtons'
import s from './NowPlaying.module.css'
import { artistRoute, useRouter } from './router'
import { WindowControls } from './Titlebar'
import { LyricsPanel, QueuePanel } from './SidePanels'
import { copyTrackName, openTrackMenu } from './trackActions'
import { useUi, type NowPlayingTab } from './ui'

interface FxItem {
  id: 'ambientBg' | 'particles' | 'wordSync' | 'effects'
  title: string
  desc: string
  active: boolean
  stateLabel?: string
  icon: ReactNode
}

function NowPlayingFxIcons({ resolvedPreset }: { resolvedPreset: ConcreteParticleStyle }) {
  const ambientBg = useSettings((st) => st.lyrics.ambientBg)
  const particles = useSettings((st) => st.lyrics.particles)
  const particleStyle = useSettings((st) => st.lyrics.particleStyle)
  const wordSync = useSettings((st) => st.lyrics.wordSync)
  const effects = useSettings((st) => st.lyrics.effects)
  const updateLyrics = useSettings((st) => st.updateLyrics)
  const [hoveredId, setHoveredId] = useState<FxItem['id'] | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!menuOpen) return
    const onPointerDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setMenuOpen(false)
      }
    }
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [menuOpen])

  const particleStateLabel = !particles
    ? 'Выкл'
    : particleStyle === 'auto'
      ? `Авто · ${PARTICLE_STYLE_META[resolvedPreset].short}`
      : PARTICLE_STYLE_META[particleStyle].short

  const items: FxItem[] = [
    {
      id: 'ambientBg',
      title: 'Живой фон',
      desc: 'Плавное цветное свечение в тон обложки',
      active: ambientBg,
      icon: <IconFxBackdrop size={16} />,
    },
    {
      id: 'particles',
      title: 'Частицы',
      desc: 'ЛКМ — вкл/выкл · ПКМ — выбрать вид частиц',
      active: particles,
      stateLabel: particleStateLabel,
      icon: <IconFxParticles size={16} />,
    },
    {
      id: 'wordSync',
      title: 'Караоке по словам',
      desc: 'Плавное заполнение слов по мере трека',
      active: wordSync,
      icon: <IconFxWordSync size={16} />,
    },
    {
      id: 'effects',
      title: 'Ритм-эффекты',
      desc: 'Движение, луч строки, проигрыши и вспышки в бит',
      active: effects,
      icon: <IconFxBeat size={16} />,
    },
  ]

  const activeTip = !menuOpen ? (items.find((item) => item.id === hoveredId) ?? null) : null

  const pickParticleStyle = (style: ParticleStyle) => {
    updateLyrics({ particles: true, particleStyle: style })
    setMenuOpen(false)
  }

  return (
    <div
      ref={wrapRef}
      className={s.fxIcons}
      role="group"
      aria-label="Эффекты фона и текста"
      onMouseLeave={() => setHoveredId(null)}
    >
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          className={s.fxIconBtn}
          aria-label={item.title}
          aria-pressed={item.active}
          aria-haspopup={item.id === 'particles' ? 'menu' : undefined}
          aria-expanded={item.id === 'particles' ? menuOpen : undefined}
          onMouseEnter={() => setHoveredId(item.id)}
          onFocus={() => setHoveredId(item.id)}
          onBlur={() => setHoveredId((cur) => (cur === item.id ? null : cur))}
          onClick={() => {
            if (item.id === 'particles' && menuOpen) {
              setMenuOpen(false)
              return
            }
            updateLyrics({ [item.id]: !item.active })
          }}
          onContextMenu={
            item.id === 'particles'
              ? (e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  setMenuOpen((v) => !v)
                }
              : undefined
          }
        >
          {item.icon}
        </button>
      ))}
      <AnimatePresence>
        {activeTip && (
          <motion.div
            key={activeTip.id}
            role="tooltip"
            className={s.fxTooltip}
            initial={{ opacity: 0, y: -4, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -3, scale: 0.98 }}
            transition={{ duration: 0.13, ease: [0.22, 1, 0.36, 1] }}
          >
            <div className={s.fxTooltipHead}>
              <span className={s.fxTooltipTitle}>{activeTip.title}</span>
              <span className={s.fxTooltipState} data-on={activeTip.active || undefined}>
                {activeTip.stateLabel ?? (activeTip.active ? 'Вкл' : 'Выкл')}
              </span>
            </div>
            <div className={s.fxTooltipDesc}>{activeTip.desc}</div>
          </motion.div>
        )}
        {menuOpen && (
          <motion.div
            key="particle-style-menu"
            role="menu"
            aria-label="Вид частиц"
            className={s.fxMenu}
            initial={{ opacity: 0, y: -5, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -4, scale: 0.97 }}
            transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
          >
            <div className={s.fxMenuTitle}>Вид частиц</div>
            {PARTICLE_STYLES.map((style) => {
              const selected = particleStyle === style
              const meta = PARTICLE_STYLE_META[style]
              const autoHint =
                style === 'auto' ? `Сейчас: ${PARTICLE_STYLE_META[resolvedPreset].short}` : meta.desc
              return (
                <button
                  key={style}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  className={s.fxMenuItem}
                  data-selected={selected || undefined}
                  onClick={() => pickParticleStyle(style)}
                >
                  <div className={s.fxMenuText}>
                    <span className={s.fxMenuLabel}>{meta.label}</span>
                    <span className={s.fxMenuSub}>{autoHint}</span>
                  </div>
                  {selected && <Check size={14} className={s.fxMenuCheck} strokeWidth={2.4} />}
                </button>
              )
            })}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

function BigScrubber({ compact = false }: { compact?: boolean }) {
  const position = usePlayer((p) => p.position)
  const duration = usePlayer((p) => p.duration || p.current?.duration || 0)
  const buffered = usePlayer((p) => p.buffered)
  const seek = usePlayer((p) => p.seek)
  const current = usePlayer((p) => p.current)
  const trackKey = current?.key
  const ytVideoId = current && serviceOf(current) === 'youtube' ? extractVideoId(current) : null
  const chapters = useYtStreamMeta((st) => (ytVideoId ? st.byVideoId[ytVideoId]?.chapters : undefined))
  const controlledBy = useControlledBy()
  const [drag, setDrag] = useState<number | null>(null)
  useEffect(() => setDrag(null), [trackKey])
  const shown = drag ?? position

  const activeChapterIdx = useMemo(() => {
    if (!chapters?.length) return -1
    let idx = 0
    for (let i = 0; i < chapters.length; i++) {
      if (shown >= chapters[i]!.startSec - 0.25) idx = i
      else break
    }
    return idx
  }, [chapters, shown])

  const activeChapter = activeChapterIdx >= 0 && chapters ? chapters[activeChapterIdx] : null

  return (
    <div className={s.bigWave} data-compact={compact || undefined}>
      {activeChapter && chapters && (
        <div className={s.chapterRow}>
          <span className={`${s.chapterTitle} truncate`} title={activeChapter.title}>
            Глава {activeChapterIdx + 1}/{chapters.length} · {activeChapter.title}
          </span>
        </div>
      )}
      {!compact && <WaveComments size={26} />}
      <WaveformScrubber
        trackKey={trackKey}
        height={compact ? 46 : 76}
        label="Позиция трека"
        value={duration ? shown / duration : 0}
        buffered={duration ? buffered / duration : 0}
        disabled={!duration || !!controlledBy}
        step={5 / Math.max(duration, 1)}
        valueText={(v) => formatTime(v * duration)}
        onChange={(v) => setDrag(v * duration)}
        onCommit={(v) => {
          setDrag(null)
          seek(v * duration)
        }}
        onCancel={() => setDrag(null)}
      />
      <div className={s.times}>
        <span>{formatTime(shown)}</span>
        <span>-{formatTime(Math.max(0, duration - shown))}</span>
      </div>
    </div>
  )
}

/** The big cover with an adaptive color backlight and subtle beat-reactive breath; a click opens it at full size. */
function CoverArt({ track, playing, sheetOpen }: { track: Track; playing: boolean; sheetOpen: boolean }) {
  const [full, setFull] = useState(false)
  const close = useCallback(() => setFull(false), [])
  const reduced = useReducedMotion()
  const visible = useWindowVisibility((x) => x.visible)
  const activeVisible = visible && sheetOpen
  const ambientBg = useSettings((st) => st.lyrics.ambientBg)
  const effectsOn = useSettings((st) => st.lyrics.effects)
  const stageRef = useRef<HTMLDivElement>(null)
  const big = track.cover?.l
  const paletteSrc = track.cover?.m || track.cover?.l || track.cover?.s
  const [haloPair, setHaloPair] = useState<{ url: string; pair: [string, string] | null } | null>(null)

  useEffect(() => {
    if (!paletteSrc) {
      setHaloPair(null)
      return
    }
    let alive = true
    void artworkPalette(paletteSrc).then((pal) => {
      if (!alive) return
      setHaloPair({
        url: paletteSrc,
        pair: pal ? [toCss(pal[0]), toCss(pal[1])] : null,
      })
    })
    return () => {
      alive = false
    }
  }, [paletteSrc])

  const reactive = ambientBg && effectsOn && !reduced

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    if (!reactive || !activeVisible) {
      el.style.setProperty('--art-kick', '0')
      el.style.setProperty('--art-vocal', '0')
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
          targetVocal = matched && wf.vocal?.length ? sampleVocalEnvelopeAt(wf.vocal, posMs) : sampled.energy * 0.6
        }
        stepBeatEnvelope(env, targetKick, targetEnergy, dtMs, targetVocal)
        el.style.setProperty('--art-kick', env.kick.toFixed(3))
        el.style.setProperty('--art-vocal', (env.vocal ?? 0).toFixed(3))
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

  const stageStyle = useMemo(() => {
    const pair = paletteSrc && haloPair?.url === paletteSrc ? haloPair.pair : null
    if (!pair) return undefined
    return {
      ['--art-c1' as string]: pair[0],
      ['--art-c2' as string]: pair[1],
    } as CSSProperties
  }, [paletteSrc, haloPair])

  return (
    <>
      <div
        ref={stageRef}
        className={s.artStage}
        style={stageStyle}
        data-reactive={ambientBg ? 'true' : 'false'}
      >
        <div className={s.artHalo} aria-hidden="true" />
        <motion.button
          type="button"
          className={s.artFrame}
          aria-label="Открыть обложку"
          disabled={!big}
          onClick={() => setFull(true)}
          animate={{ scale: reduced || playing ? 1 : 0.86 }}
          transition={reduced ? { duration: 0 } : { type: 'spring', stiffness: 220, damping: 20 }}
        >
          <div className={s.artInner}>
            <Artwork src={track.cover?.l} size="100%" radius={14} seed={track.key} />
          </div>
        </motion.button>
      </div>
      <CoverViewer src={full && big ? big : null} alt={`${track.title} — ${track.artist}`} onClose={close} />
    </>
  )
}

export function NowPlaying() {
  const open = useUi((u) => u.nowPlaying)
  const [sheetHidden, setSheetHidden] = useState(!open)
  if (open && sheetHidden) setSheetHidden(false)
  const tab = useUi((u) => u.tab)
  const current = usePlayer((p) => p.current)
  const isPlaying = usePlayer((p) => p.isPlaying)
  const isLoading = usePlayer((p) => p.isLoading)
  const shuffle = usePlayer((p) => p.shuffle)
  const repeat = usePlayer((p) => p.repeat)
  const volume = usePlayer((p) => p.volume)
  const muted = usePlayer((p) => p.muted)
  const remoteName = usePlayer((p) => p.remoteName)
  const { toggle, next, prev, toggleShuffle, cycleRepeat, setVolume } = usePlayer.getState()
  const controlledBy = useControlledBy()
  const push = useRouter((r) => r.push)
  const particlesOn = useSettings((st) => st.lyrics.particles)
  const particleStyle = useSettings((st) => st.lyrics.particleStyle)
  const ambientBgOn = useSettings((st) => st.lyrics.ambientBg)
  const fullscreen = useUi((u) => u.fullscreen)
  const videoTheater = useUi((u) => u.videoTheater)
  const videoSideExpanded = useUi((u) => u.videoSideExpanded)
  const toggleVideoSideExpanded = useUi((u) => u.toggleVideoSideExpanded)
  const sideOpen = useUi((u) => u.sideOpen)
  const setSideOpen = useUi.getState().setSideOpen
  const reduced = useReducedMotion()
  const [lyricsTheater, setLyricsTheater] = useState(false)
  const isYouTube = current ? serviceOf(current) === 'youtube' : false
  const isVideoTheater = isYouTube && videoTheater && !fullscreen

  const lyricsQuery = useQuery({
    queryKey: ['lyrics', current?.key],
    queryFn: () => findLyrics(current!),
    enabled: !!current && open && particleStyle === 'auto',
    staleTime: Infinity,
  })
  const autoMood = useMemo(
    () => (lyricsQuery.data?.lines?.length ? analyzeLyricsOffline(lyricsQuery.data.lines).mood : null),
    [lyricsQuery.data],
  )
  const resolvedParticlePreset = resolveParticleStyle(
    particleStyle,
    autoMood,
    Boolean(lyricsQuery.data?.instrumental),
  )

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        const { fullscreen: isFs, sideOpen: isSideOpen } = useUi.getState()
        if (isFs) {
          e.preventDefault()
          void useUi.getState().setFullscreen(false)
        } else if (isSideOpen && window.matchMedia('(max-width: 1080px)').matches) {
          e.preventDefault()
          useUi.getState().setSideOpen(false)
        } else {
          useUi.getState().closeNowPlaying()
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  const setTab = (t: NowPlayingTab) => useUi.getState().setTab(t)
  const toggleSide = (t: NowPlayingTab) => {
    if (sideOpen && tab === t) setSideOpen(false)
    else {
      setTab(t)
      setSideOpen(true)
    }
  }

  if (!current) return null

  return (
    <motion.section
      key="now-playing"
      className={s.sheet}
      data-closed={!open || undefined}
      data-hidden={(!open && sheetHidden) || undefined}
      data-fullscreen={fullscreen || undefined}
      data-video-theater={isVideoTheater || undefined}
      aria-label="Сейчас играет"
      aria-hidden={!open || undefined}
      inert={!open || undefined}
      initial={reduced ? { opacity: 0, y: '0%' } : { opacity: 1, y: '100%' }}
      animate={
        reduced
          ? { opacity: open ? 1 : 0, y: '0%' }
          : { opacity: 1, y: open ? '0%' : '100%' }
      }
      transition={
        reduced
          ? { duration: 0.08 }
          : { type: 'spring', stiffness: 280, damping: 33, mass: 0.85 }
      }
      onAnimationComplete={() => {
        if (!useUi.getState().nowPlaying) setSheetHidden(true)
      }}
    >
      <NowPlayingBackdrop src={current.cover?.m || current.cover?.l || current.cover?.s} enabled={ambientBgOn} />
      <div className={s.scrim} />
      <ParticlesCanvas
        mode="ambient"
        stylePreset={resolvedParticlePreset}
        enabled={particlesOn && open}
        playing={isPlaying && open}
        trackKey={current.key}
        duration={current.duration}
        className={s.particles}
      />
      {!(isYouTube && fullscreen) && (
        <div className={s.chrome} data-tauri-drag-region>
          <div className={s.chromeLeft}>
            <IconButton label="Свернуть" onClick={() => useUi.getState().closeNowPlaying()}>
              <ChevronDown size={22} strokeWidth={2.2} />
            </IconButton>
          </div>
          <WindowControls />
        </div>
      )}

      <div
        className={s.layout}
        data-video={isYouTube || undefined}
        data-video-theater={isVideoTheater || undefined}
        data-side-expanded={(isVideoTheater && videoSideExpanded) || undefined}
        data-theater={(!isVideoTheater && lyricsTheater) || undefined}
        data-fullscreen={fullscreen || undefined}
      >
        <div className={s.stage}>
          {isYouTube ? (
            <YouTubeVideoStage track={current} playing={isPlaying} />
          ) : (
            <CoverArt track={current} playing={isPlaying} sheetOpen={open} />
          )}

              <div className={s.controls}>
                {remoteName && <div className={s.remoteNote}>Играет на устройстве «{remoteName}»</div>}
                <div className={s.titleRow}>
                  <div className={s.titleBlock}>
                    <button type="button" className={`${s.title} ${s.copyTitle} truncate`} title="Нажмите, чтобы скопировать название" onClick={() => copyTrackName(current)}>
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

                <BigScrubber compact={isVideoTheater} />

                <div className={s.transport}>
                  <IconButton size={40} plain active={shuffle} label="Перемешать" onClick={toggleShuffle} disabled={!!controlledBy}>
                    <IconShuffle size={21} />
                  </IconButton>
                  <IconButton size={56} plain label="Предыдущий" onClick={() => prev()} disabled={!!controlledBy}>
                    <IconBackward size={36} />
                  </IconButton>
                  <IconButton className={s.big} size={64} plain label={isPlaying || isLoading ? 'Пауза' : 'Играть'} onClick={toggle}>
                    {isLoading ? <Spinner size={30} /> : isPlaying ? <IconPause size={46} /> : <IconPlay size={46} />}
                  </IconButton>
                  <IconButton size={56} plain label="Следующий" onClick={() => next(true)} disabled={!!controlledBy}>
                    <IconForward size={36} />
                  </IconButton>
                  <IconButton size={40} plain active={repeat !== 'off'} label="Повтор" onClick={cycleRepeat} disabled={!!controlledBy}>
                    <IconRepeat size={21} one={repeat === 'one'} />
                  </IconButton>
                </div>

                <div className={s.volumeRow}>
                  <IconSpeaker size={16} level={0} />
                  <Slider size="sm" label="Громкость" value={muted ? 0 : volume} wheelStep={0.05} onChange={setVolume} onCommit={setVolume} />
                  <IconSpeaker size={18} level={3} />
                  <EqualizerButton plain />
                  <IconButton size={32} plain active={sideOpen && tab === 'lyrics'} label="Текст" onClick={() => toggleSide('lyrics')}>
                    <IconLyrics size={18} />
                  </IconButton>
                  <IconButton size={32} plain active={sideOpen && tab === 'queue'} label="Очередь" onClick={() => toggleSide('queue')}>
                    <IconQueue size={18} />
                  </IconButton>
                </div>
              </div>
            </div>

            {sideOpen && <div className={s.sideBackdrop} aria-hidden="true" onClick={() => setSideOpen(false)} />}
            <aside className={s.side} data-forced={sideOpen || undefined}>
              <div className={s.sideHeader}>
                <div className={s.sideTopCapsule}>
                  <Segmented
                    id="np-tabs"
                    value={tab}
                    onChange={setTab}
                    options={[
                      { value: 'queue', label: 'Далее' },
                      { value: 'lyrics', label: 'Текст' },
                    ]}
                  />
                  <NowPlayingFxIcons resolvedPreset={resolvedParticlePreset} />
                </div>
                {isVideoTheater ? (
                  <IconButton
                    size={32}
                    className={`${s.theaterBtn} ${s.sideExpandBtn}`}
                    data-active={videoSideExpanded || undefined}
                    label={videoSideExpanded ? 'Свернуть панель' : 'Развернуть панель на всю высоту'}
                    onClick={toggleVideoSideExpanded}
                  >
                    {videoSideExpanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
                  </IconButton>
                ) : (
                  <IconButton
                    size={32}
                    className={s.theaterBtn}
                    data-active={lyricsTheater || undefined}
                    label={lyricsTheater ? 'Компактная панель' : 'Широкая панель'}
                    onClick={() => setLyricsTheater((v) => !v)}
                  >
                    {lyricsTheater ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
                  </IconButton>
                )}
                <IconButton size={32} className={s.sideCloseBtn} label="Закрыть панель" onClick={() => setSideOpen(false)}>
                  <X size={16} />
                </IconButton>
              </div>
              <div className={s.sidePanel}>{tab === 'queue' ? <QueuePanel /> : <LyricsPanel theater={lyricsTheater} />}</div>
            </aside>
          </div>
    </motion.section>
  )
}
