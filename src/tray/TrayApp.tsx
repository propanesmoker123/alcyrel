import { AppWindow, Heart, Power, Search, Sparkles } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import { useEffect, useState, type WheelEvent } from 'react'
import appIcon from '../assets/app-icon.png'
import { Artwork } from '../components/Artwork'
import { animateHeart } from '../components/likeFeedback'
import { PlaybackLoader } from '../components/controls'
import { TooltipHost } from '../components/Hint'
import { IconBackward, IconForward, IconPause, IconPlay, IconRepeat, IconShuffle, IconSpeaker } from '../components/Icons'
import { Slider } from '../components/Slider'
import { EV, type PlayerCommand, type PlayerSnapshot } from '../lib/events'
import { DEFAULT_SETTINGS, type IslandSettings } from '../lib/settings'
import { emitTo, invoke, listen } from '../lib/tauri'
import s from './tray.module.css'

interface TrayOpenPayload {
  anchor?: 'top' | 'bottom'
}

const send = (cmd: PlayerCommand) => void emitTo('main', EV.playerCommand, cmd)
const setIsland = (patch: Partial<IslandSettings>) => void emitTo('main', EV.islandSet, patch)
const hideTray = () => void invoke('tray_hide').catch(() => {})
const showMain = () => void invoke('tray_show_main').catch(() => {})
const openSearch = () => void invoke('tray_open_search').catch(() => {})
const quitApp = () => void invoke('app_quit').catch(() => {})

function speakerLevel(volume: number, muted: boolean): 0 | 1 | 2 | 3 {
  if (muted || volume <= 0.001) return 0
  if (volume < 0.34) return 1
  if (volume < 0.68) return 2
  return 3
}

export function TrayApp() {
  const [st, setSt] = useState<PlayerSnapshot | null>(null)
  const [island, setIslandState] = useState<IslandSettings>(DEFAULT_SETTINGS.island)
  const [anchor, setAnchor] = useState<'top' | 'bottom'>('bottom')
  const [openSeq, setOpenSeq] = useState(0)
  const reduced = Boolean(useReducedMotion() || st?.lowPower)

  useEffect(() => {
    const offs = [
      listen<PlayerSnapshot>(EV.playerState, (e) => {
        const next = e.payload
        document.documentElement.toggleAttribute('data-low-power', !!next.lowPower)
        if (next.accent) document.documentElement.style.setProperty('--accent', next.accent)
        setSt(next)
      }),
      listen<IslandSettings>(EV.islandSettings, (e) => setIslandState(e.payload)),
      listen<TrayOpenPayload>(EV.trayOpen, (e) => {
        setAnchor(e.payload?.anchor === 'top' ? 'top' : 'bottom')
        setOpenSeq((n) => n + 1)
        void emitTo('main', EV.requestState, null).catch(() => {})
      }),
    ]
    void emitTo('main', EV.requestState, null).catch(() => {})
    return () => {
      for (const p of offs) void p.then((f) => f())
    }
  }, [])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        hideTray()
      } else if (e.key === ' ' && st?.track && !(e.target instanceof HTMLElement && e.target.closest('button, [role="slider"]'))) {
        e.preventDefault()
        send({ type: 'toggle' })
      }
    }
    const onContextMenu = (e: MouseEvent) => e.preventDefault()
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('contextmenu', onContextMenu)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('contextmenu', onContextMenu)
    }
  }, [st?.track])

  const track = st?.track ?? null
  const volume = st?.volume ?? 1
  const muted = st?.muted ?? false
  const shownVol = muted ? 0 : volume
  const canLike = Boolean(track)

  const onVolumeWheel = (e: WheelEvent) => {
    if (!st || e.defaultPrevented) return
    e.preventDefault()
    send({ type: 'volumeBy', value: e.deltaY < 0 ? 0.05 : -0.05 })
  }

  return (
    <div
      className={s.stage}
      data-anchor={anchor}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) hideTray()
      }}
    >
      <motion.div
        key={openSeq}
        role="menu"
        aria-label="Меню Alcyrel"
        className={s.panel}
        style={{ transformOrigin: anchor === 'top' ? 'top center' : 'bottom center' }}
        initial={reduced ? { opacity: 0 } : { opacity: 0, y: anchor === 'top' ? -6 : 6, scale: 0.97 }}
        animate={reduced ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
        transition={reduced ? { duration: 0.01 } : { duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
      >
        {track ? (
          <div className={s.playerCard}>
            <div className={s.trackRow}>
              <button type="button" className={s.trackOpen} data-tip="Открыть плеер" onClick={showMain}>
                <Artwork crossfade src={track.cover || track.coverLarge} size={40} radius={9} seed={track.key} />
                <span className={s.trackMeta}>
                  <span className={s.trackTitle}>{track.title}</span>
                  <span className={s.trackArtist}>{track.artist}</span>
                </span>
              </button>
              {canLike && (
                <button
                  type="button"
                  className={s.likeBtn}
                  data-liked={track.liked || undefined}
                  aria-label={track.liked ? 'Убрать из любимых' : 'Добавить в любимые'}
                  data-tip={track.liked ? 'Убрать из любимых' : 'В любимые'}
                  aria-pressed={track.liked}
                  onClick={(event) => {
                    animateHeart(event.currentTarget)
                    send({ type: 'toggleLike' })
                  }}
                >
                  <Heart size={15} strokeWidth={2.1} fill={track.liked ? 'currentColor' : 'none'} />
                </button>
              )}
            </div>

            <div className={s.transport}>
              <button
                type="button"
                className={s.ctrlBtn}
                data-active={st?.shuffle || undefined}
                aria-label="Перемешать"
                data-tip="Перемешать"
                onClick={() => send({ type: 'toggleShuffle' })}
              >
                <IconShuffle size={15} />
              </button>
              <button
                type="button"
                className={s.ctrlBtn}
                aria-label="Предыдущий трек"
                data-tip="Предыдущий"
                onClick={() => send({ type: 'prev' })}
              >
                <IconBackward size={19} />
              </button>
              <button
                type="button"
                className={s.playBtn}
                aria-busy={st?.isLoading || undefined}
                aria-label={st?.isPlaying || st?.isLoading ? 'Пауза' : 'Воспроизвести'}
                data-tip={st?.isPlaying || st?.isLoading ? 'Пауза' : 'Играть'}
                onClick={() => send({ type: 'toggle' })}
              >
                {st?.isLoading ? <PlaybackLoader size={16} /> : st?.isPlaying ? <IconPause size={19} /> : <IconPlay size={19} />}
              </button>
              <button
                type="button"
                className={s.ctrlBtn}
                aria-label="Следующий трек"
                data-tip="Следующий"
                onClick={() => send({ type: 'next' })}
              >
                <IconForward size={19} />
              </button>
              <button
                type="button"
                className={s.ctrlBtn}
                data-active={(st && st.repeat !== 'off') || undefined}
                aria-label="Повтор"
                data-tip={st?.repeat === 'one' ? 'Повтор одного трека' : st?.repeat === 'all' ? 'Повтор очереди' : 'Без повтора'}
                onClick={() => send({ type: 'cycleRepeat' })}
              >
                <IconRepeat size={15} one={st?.repeat === 'one'} />
              </button>
            </div>

            <div className={s.volumeRow} onWheel={onVolumeWheel}>
              <button
                type="button"
                className={s.muteBtn}
                aria-label={muted ? 'Включить звук' : 'Выключить звук'}
                data-tip={muted ? 'Включить звук' : 'Без звука'}
                onClick={() => send({ type: 'toggleMute' })}
              >
                <IconSpeaker size={15} level={speakerLevel(volume, muted)} />
              </button>
              <Slider
                size="sm"
                label="Громкость"
                value={shownVol}
                wheelStep={0.05}
                onChange={(v) => send({ type: 'volume', value: v })}
                onCommit={(v) => send({ type: 'volume', value: v })}
              />
              <span className={s.volumeVal}>{Math.round(shownVol * 100)}%</span>
            </div>
          </div>
        ) : (
          <button type="button" className={s.brandCard} onClick={showMain}>
            <img className={s.brandIcon} src={appIcon} alt="" />
            <span className={s.brandMeta}>
              <span className={s.brandTitle}>Alcyrel</span>
              <span className={s.brandSub}>Включите музыку в плеере</span>
            </span>
          </button>
        )}

        <div className={s.sep} role="separator" />

        <div className={s.actions}>
          <button type="button" role="menuitem" className={s.item} onClick={showMain}>
            <AppWindow size={16} strokeWidth={1.9} className={s.itemIcon} />
            <span className={s.itemLabel}>Открыть Alcyrel</span>
          </button>

          <button type="button" role="menuitem" className={s.item} onClick={openSearch}>
            <Search size={16} strokeWidth={1.9} className={s.itemIcon} />
            <span className={s.itemLabel}>Быстрый поиск</span>
          </button>

          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={island.enabled}
            className={s.item}
            onClick={() => setIsland({ enabled: !island.enabled })}
          >
            <Sparkles size={16} strokeWidth={1.9} className={s.itemIcon} />
            <span className={s.itemLabel}>Динамический остров</span>
            <span className={s.togglePill} data-on={island.enabled || undefined} aria-hidden="true">
              <i className={s.toggleThumb} />
            </span>
          </button>
        </div>

        <div className={s.sep} role="separator" />

        <div className={s.actions}>
          <button type="button" role="menuitem" className={`${s.item} ${s.danger}`} onClick={quitApp}>
            <Power size={16} strokeWidth={1.9} className={s.itemIcon} />
            <span className={s.itemLabel}>Закрыть Alcyrel</span>
          </button>
        </div>
      </motion.div>
      <TooltipHost />
    </div>
  )
}
