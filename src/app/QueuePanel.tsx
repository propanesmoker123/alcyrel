import { ArrowDown, ArrowUp, AudioLines, CirclePause, ListEnd, ListFilter, ListMusic, ListPlus, LocateFixed, MoreHorizontal, Shuffle, Trash2, X } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import { Fragment, memo, useContext, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { Artwork } from '../components/Artwork'
import { IconButton } from '../components/controls'
import { PanelFindBar, PanelFindButton, useFindResults, usePanelFind } from '../components/PanelFind'
import { ServiceLogo } from '../components/ServiceLogo'
import { formatLongDuration, formatTime, pluralRu } from '../lib/format'
import { useSettings } from '../lib/settings'
import { useWindowVisibility } from '../lib/windowVisibility'
import { remainingSeconds } from '../player/logic'
import { current, movedPosition, type QueueState } from '../player/queue'
import { usePlayer, type QueueSnapshot } from '../player/store'
import { serviceOf, type Track } from '../vk/models'
import { QueueVisual } from './QueueEffects'
import { ArtworkOnly } from './galleryState'
import { keyboardTarget, queueFindPlan } from './queueNavigation'
import {
  canEstimateTail, currentAnchor, GROUP, HEADER, initialQueueViewport, queueEffectFor, queueOffset, queueOrdinals,
  queueViewport, remainingMinutes, ROW, VIRTUAL_THRESHOLD, type QueueBookmark,
} from './queuePresentation'
import { useSheet } from './sheetStore'
import { showMenu } from './menu'
import { toast } from './toast'
import { openTrackMenu } from './trackActions'
import { useUi } from './ui'
import { useQueueDrag } from './useQueueDrag'
import { useQueueNavigation } from './useQueueNavigation'
import s from './QueuePanel.module.css'

const dimensions = { '--queue-row': ROW + 'px', '--queue-group': GROUP + 'px', '--queue-header': HEADER + 'px' } as CSSProperties
const fullScroll = new WeakMap<number[], QueueBookmark>()
const nextIcon = <ListEnd size={16} aria-hidden />
const removeIcon = <X size={15} strokeWidth={2.2} />

/** Searching, dragging and moving keyboard focus can re-render the list several
 * times per second. Keep an existing artwork and service tag out of that path. */
const QueueDetails = memo(function QueueDetails({ src, seed, title, artist, available, service }: {
  src?: string
  seed: string
  title: string
  artist: string
  available: boolean
  service: ReturnType<typeof serviceOf>
}) {
  return (
    <>
      <div className={s.art}>
        <Artwork src={src} size="100%" radius={8} seed={seed} />
        <ServiceLogo id={service} size={14} className={s.service} />
      </div>
      <div className={s.text}>
        <div className={s.title + ' truncate'}>{title}</div>
        <div className={s.artist + ' truncate'}>{available ? artist : 'Недоступен · ' + artist}</div>
      </div>
    </>
  )
})

/** Only this line subscribes to rounded time. The length of a live stream can differ from its catalog entry. */
function QueueHeader({ queue, locate, finder }: {
  queue: QueueState<Track>
  locate: () => void
  finder: ReturnType<typeof usePanelFind>
}) {
  const source = usePlayer((p) => p.source?.label)
  const youtubeShelf = source?.startsWith('YouTube · ') ? source.slice('YouTube · '.length) : null
  const { order, pos } = queue
  const rest = useMemo(() => canEstimateTail(queue.items, order, pos)
    ? remainingSeconds(queue, current(queue)?.duration || 0) : null, [queue, order, pos])
  const minutes = usePlayer(p => remainingMinutes(rest, p.duration || p.current?.duration || 0, p.position))
  const time = minutes ? formatLongDuration(minutes * 60) : ''
  const size = order.length.toLocaleString('ru')
  const unit = pluralRu(order.length, 'трек', 'трека', 'треков')
  const currentNum = (pos + 1).toLocaleString('ru')
  const remainingTracks = Math.max(0, order.length - pos)
  const remainingUnit = pluralRu(remainingTracks, 'трек', 'трека', 'треков')
  const save = () => useSheet.getState().open({ kind: 'save-queue', tracks: order.map((index) => queue.items[index]) })
  const upcoming = Math.max(0, order.length - pos - 1)
  const openManageMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    const { shuffleUpNext, dedupeQueue, clearUpNext, snapshotQueue, restoreQueueSnapshot } = usePlayer.getState()
    const undoSnapshot = (prev: QueueSnapshot | null) => {
      if (!prev) return undefined
      let undone = false
      return {
        label: 'Отменить',
        run: () => {
          if (undone) return
          undone = true
          restoreQueueSnapshot(prev)
        },
      }
    }
    showMenu(e, [
      {
        label: 'Перемешать далее',
        icon: <Shuffle size={16} />,
        disabled: upcoming < 2,
        onSelect: () => {
          const prev = snapshotQueue()
          shuffleUpNext()
          toast('Оставшаяся очередь перемешана', 'queue', undoSnapshot(prev))
        },
      },
      {
        label: 'Убрать дубликаты',
        icon: <ListFilter size={16} />,
        disabled: upcoming < 1,
        onSelect: () => {
          const prev = snapshotQueue()
          const removed = dedupeQueue()
          if (removed > 0) {
            toast(`Убрано дубликатов: ${removed}`, 'removed', undoSnapshot(prev))
          } else {
            toast('Дубликатов в очереди нет', 'info')
          }
        },
      },
      {
        label: 'Очистить далее',
        icon: <Trash2 size={16} />,
        danger: true,
        disabled: upcoming < 1,
        onSelect: () => {
          const prev = snapshotQueue()
          const removed = clearUpNext()
          if (removed > 0) {
            toast(
              `Очищено далее: ${removed} ${pluralRu(removed, 'трек', 'трека', 'треков')}`,
              'removed',
              undoSnapshot(prev),
            )
          }
        },
      },
    ])
  }
  return (
    <>
      <div className={s.headerText}>
        <h2 className="truncate" data-tip={source} aria-label={source || 'Очередь'}>
          {youtubeShelf ? <><ServiceLogo id="youtube" size={16} /> {youtubeShelf}</> : source || 'Очередь'}
        </h2>
        <div className={s.headerMeta} data-long={order.length >= 1000 || undefined}>
          {pos > 0 ? (
            <span data-tip={`Трек ${currentNum} из ${size} · всего ${size} ${unit}`}>
              {currentNum}<span className={s.posWord}> из </span><span className={s.posSlash} aria-hidden>/</span>{size}
            </span>
          ) : (
            <span data-tip={size + ' ' + unit}>{size}<span className={s.unit}> {unit}</span></span>
          )}
          {time && <>
            <span aria-hidden>·</span>
            <span className={s.remaining} data-tip={`Осталось ${time} (${remainingTracks} ${remainingUnit}) без учёта повторов и пауз`}>
              <span className={s.remainingPrefix}>Осталось </span>
              <span className={s.remainingShort} aria-hidden>ост. </span>
              {time}
            </span>
          </>}
        </div>
      </div>
      <PanelFindButton finder={finder} label="Поиск по очереди" />
      <IconButton size={32} label="К текущему треку" onClick={locate} title={'К текущему треку · ' + (pos + 1) + ' из ' + order.length}>
        <LocateFixed size={16} aria-hidden />
      </IconButton>
      <IconButton size={32} label="Сохранить очередь в плейлист" onClick={save}>
        <ListPlus size={18} aria-hidden />
      </IconButton>
      <IconButton size={32} label="Управление очередью" aria-haspopup="menu" onClick={openManageMenu}>
        <MoreHorizontal size={17} aria-hidden />
      </IconButton>
    </>
  )
}

/** A thin elapsed-time rail. The parent list does not subscribe to playback ticks. */
function QueueProgress({ active }: { active: boolean }) {
  const fraction = usePlayer((p) => {
    if (!active) return 0
    const duration = p.duration || p.current?.duration || 0
    return duration > 0 ? Math.round(Math.max(0, Math.min(1, p.position / duration)) * 500) / 500 : 0
  })
  return <span aria-hidden className={s.rail}><i style={{ transform: 'scaleX(' + fraction + ')' }} /></span>
}

export function QueuePanel({ choice, compact = false }: { choice?: Exclude<ReturnType<typeof queueEffectFor>, 'off'>; compact?: boolean }) {
  // The theater dock has room for only two rows. Reopen it on the live pair
  // even when the previous visit ended in the history or search results.
  const queueScroll = compact ? undefined : fullScroll
  const queue = usePlayer((p) => p.queue)
  const remoteName = usePlayer((p) => p.remoteName)
  const mix = usePlayer((p) => p.source?.kind === 'mix')
  const playing = usePlayer((p) => p.isPlaying)
  const loading = usePlayer((p) => p.isLoading)
  const open = useUi((u) => u.nowPlaying)
  const visible = useWindowVisibility((v) => v.visible)
  const artworkOnly = useContext(ArtworkOnly)
  const animate = visible && !artworkOnly && open
  const lowPower = useSettings((st) => st.lowPower)
  const preset = useSettings((st) => st.queueEffect)
  const still = Boolean(useReducedMotion()) || lowPower || preset === 'off'
  const { jumpTo, removeFromQueue, restoreRemovedTrack, moveInQueue, playNextFromQueue } = usePlayer.getState()
  const list = useRef<HTMLOListElement>(null)
  const order = queue?.order
  const playPos = queue?.pos ?? 0
  const count = order?.length ?? 0
  const items = queue?.items
  const ordinals = items && queueOrdinals(items)
  const enabled = open && !remoteName && count > 0
  const finder = usePanelFind(enabled)
  const cache = useMemo(() => new WeakMap<Track, string>(), [])
  const plan = useMemo(() => queueFindPlan(items && order ? { items, order } : null, finder.query, cache),
    [items, order, finder.query, cache])
  const results = useFindResults(plan, playPos)
  const key = queue ? current(queue)?.key ?? '' : ''
  const effect = queueEffectFor(choice ?? preset, key, still)
  const { drag, begin, capture, ignoreClick } = useQueueDrag(list, order, playPos, still, open && visible && !remoteName)
  const pos = drag ? movedPosition(playPos, drag.from, drag.to) : playPos
  const [viewport, setViewport] = useState(() =>
    initialQueueViewport(playPos, window.innerHeight, order && queueScroll?.get(order), compact),
  )
  const previous = useRef<{ key: string; pos: number; order: number[]; shuffle: boolean; compact: boolean } | null>(null)
  const shuffle = queue?.shuffle ?? false
  const locate = (smooth: boolean) => {
    const box = list.current?.parentElement
    if (!box) return
    const top = currentAnchor(playPos, compact)
    const nearby = Math.abs(box.scrollTop - top) < box.clientHeight * 1.5
    box.scrollTo({ top, behavior: smooth && nearby && !still ? 'smooth' : 'instant' })
  }

  useLayoutEffect(() => {
    const box = list.current?.parentElement
    if (!box || !order || remoteName || !open) {
      // Reopening during the closing animation can reuse the same DOM nodes.
      previous.current = null
      return
    }
    const prior = previous.current?.compact === compact ? previous.current : null
    const saved = queueScroll?.get(order)
    if (!prior && saved?.pos === playPos) box.scrollTo({ top: saved.top, behavior: 'instant' })
    else if (!prior || prior.key !== key || prior.shuffle !== shuffle || (prior.order === order && prior.pos !== playPos)) {
      // A reorder or deletion above the cursor is not a track change. Stay where the user is editing.
      const editing = prior?.order === order && !!list.current?.querySelector(':focus-visible')
      if (!editing) locate(Boolean(prior && prior.order === order))
    }
    previous.current = { order, pos: playPos, key, shuffle, compact }
    const remember = () => {
      const height = box.clientHeight
      if (!height) return
      const top = box.scrollTop
      queueScroll?.set(order, { pos: playPos, top, height, screen: window.innerHeight })
      if (count <= VIRTUAL_THRESHOLD) return
      const next = queueViewport(top, height)
      setViewport(v => v.top === next.top && v.height === next.height ? v : next)
    }
    remember()
    const observer = new ResizeObserver(remember)
    observer.observe(box)
    box.addEventListener('scroll', remember, { passive: true })
    return () => {
      observer.disconnect()
      box.removeEventListener('scroll', remember)
    }
  }, [order, playPos, count, key, shuffle, open, remoteName, compact, queueScroll])

  useLayoutEffect(() => {
    const node = list.current
    const box = node?.parentElement
    if (!node || !box || !open || still) return
    const top = box.scrollTop
    const bottom = top + box.clientHeight
    const visibleRows = Array.from(node.querySelectorAll<HTMLElement>('[data-queue-idx]'))
      .filter(el => el.offsetTop + ROW > top && el.offsetTop < bottom)
    // Read all final styles before starting the first animation.
    const enter = visibleRows.slice(0, 10).map(el => ({ el, opacity: getComputedStyle(el).opacity }))
    const animations = enter.map(({ el, opacity }, i) => el.animate(
      [{ opacity: .2, translate: '0 7px' }, { opacity, translate: '0 0' }],
      { duration: 230, delay: i * 19, easing: 'cubic-bezier(.22, 1, .36, 1)', fill: 'backwards' },
    ))
    return () => { for (const animation of animations) animation.cancel() }
  }, [open, still])

  const { start, end, tabStop, focusRow, rememberFocus } = useQueueNavigation(
    list, order, playPos, viewport, enabled && visible && !drag, results.selected,
  )

  if (remoteName || !queue || !order || !count || !ordinals) {
    return <div className={s.empty}><ListMusic size={25} aria-hidden />
      <span>{remoteName ? 'Очередь на устройстве «' + remoteName + '»' : 'Очередь пуста'}</span>
    </div>
  }

  const canDrag = count > 1
  const upcoming = count - pos - 1
  const move = (from: number, to: number, refocus = false) => {
    if (usePlayer.getState().queue?.order !== order || to < 0 || to >= count || drag) return
    capture()
    moveInQueue(from, to)
    if (refocus) focusRow(to)
  }
  const activate = (index: number, next: boolean) => {
    const live = usePlayer.getState().queue
    if (!live || live.order !== order || drag) return
    if (live.pos !== index && !live.items[live.order[index]]?.playable) return
    if (finder.open) finder.close(false)
    if (next && live.pos !== index) {
      capture()
      playNextFromQueue(index)
      const currentQueue = usePlayer.getState().queue
      if (currentQueue) focusRow(currentQueue.pos + 1)
    } else {
      if (live.pos !== index) jumpTo(index)
      focusRow(index)
    }
  }
  const hit = results.selected === null ? null : queue.items[order[results.selected]]
  return (
    <>
      <div className={s.header} style={dimensions}>
        {finder.open ? (
          <PanelFindBar finder={finder} results={results} label="Поиск по очереди"
            placeholder="Трек, исполнитель или #номер" actionLabel="Перейти к треку"
            secondaryLabel={results.selected !== playPos ? 'Поставить следующим' : undefined}
            actionDisabled={!!hit && !hit.playable && results.selected !== playPos}
            hint="Стрелки вверх и вниз — совпадения. Enter — включить. Shift + Enter — поставить следующим. Esc — закрыть."
            selectedName={hit ? hit.title + ' · ' + hit.artist + (hit.playable ? '' : ' · Трек недоступен') : undefined}
            activate={next => { if (results.selected !== null) activate(results.selected, next) }}
          />
        ) : <QueueHeader queue={queue} locate={() => { rememberFocus(playPos); locate(true) }} finder={finder} />}
      </div>
      <ol ref={list} className={s.list} aria-label="Очередь воспроизведения"
        style={{ ...dimensions, '--queue-index': Math.max(24, String(count).length * 7) + 'px' } as CSSProperties}
        data-reordering={Boolean(drag) || undefined} data-still={still || undefined}>
        {start > 0 && <li aria-hidden style={{ height: queueOffset(start, pos) }} />}
        {Array.from({ length: end - start }, (_, offset) => {
          const index = start + offset
          const item = order[drag ? movedPosition(index, drag.to, drag.from) : index]
          const t = queue.items[item]
          const rowKey = t.key + '#' + ordinals[item]
          const active = index === pos
          const played = index < pos
          const available = active || t.playable
          const time = t.isLive ? 'Эфир' : Number.isFinite(t.duration) && t.duration > 0 ? formatTime(t.duration) : '—'
          const dragging = drag?.to === index
          const play = () => {
            if (finder.open) activate(index, false)
            else if (!active && available && !drag && usePlayer.getState().queue?.order === order) jumpTo(index)
          }
          return (
            <Fragment key={rowKey}>
              {index === 0 && played && <li className={s.group} data-flip-id="group:played">
                Уже играло <span>{pos}</span>
              </li>}
              {active && <li className={s.group} data-active data-flip-id="group:current">
                {loading ? 'Загрузка' : playing ? 'Сейчас играет' : 'На паузе'}
                {(finder.open || pos === 0) && <span>{pos + 1} из {count}</span>}
              </li>}
              {index === pos + 1 && <li className={s.group} data-flip-id="group:next">
                Далее <span>{upcoming}</span>
              </li>}
              <li className={s.row} tabIndex={tabStop === index ? 0 : -1} data-flip-id={rowKey} data-queue-idx={index}
                data-find-hit={!drag && results.selected === index || undefined} onFocus={() => rememberFocus(index)}
                data-played={played || undefined} data-current={active || undefined} data-dragging={dragging || undefined}
                data-unavailable={!available || undefined} data-can-drag={canDrag || undefined}
                aria-current={active ? 'true' : undefined} aria-posinset={index + 1} aria-setsize={count}
                aria-keyshortcuts={canDrag ? 'Alt+ArrowUp Alt+ArrowDown' + (available && !active ? ' Shift+Enter' : '') : undefined}
                data-tip={available ? t.title + ' · ' + t.artist : 'Трек недоступен'}
                onPointerDown={(e) => begin(e, index)}
                onClick={(e) => { if (!ignoreClick.current && e.detail <= 1) play() }}
                onContextMenu={(e) => {
                  if (drag) { e.preventDefault(); return }
                  openTrackMenu(e, t, { inNowPlaying: true, queuePos: index, extra: canDrag ? [
                    { label: 'Переместить выше', icon: <ArrowUp size={16} />, shortcut: 'Alt + ↑', disabled: index === 0, onSelect: () => move(index, index - 1) },
                    { label: 'Переместить ниже', icon: <ArrowDown size={16} />, shortcut: 'Alt + ↓', disabled: index === count - 1, onSelect: () => move(index, index + 1) },
                  ] : undefined })
                }}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget || drag || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return
                  if (e.altKey && !e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
                    e.preventDefault()
                    move(index, index + (e.key === 'ArrowUp' ? -1 : 1), true)
                  } else if (!e.altKey && e.key === 'Enter') {
                    e.preventDefault()
                    if (!e.repeat) activate(index, e.shiftKey)
                  } else if (!e.altKey && !e.shiftKey) {
                    const target = keyboardTarget(e.key, index, count, list.current?.parentElement?.clientHeight ?? viewport.height)
                    if (target === null) return
                    e.preventDefault()
                    focusRow(target)
                  }
                }}>
                <div className={s.number} data-large={index >= 999 || undefined} data-queue-handle aria-hidden>
                  {active ? (playing ? <AudioLines size={16} /> : <CirclePause size={15} />) : <span>{index + 1}</span>}
                </div>
                <QueueDetails src={t.cover?.s} seed={t.key} title={t.title} artist={t.artist}
                  available={available} service={serviceOf(t)} />
                {active ? (
                  <>
                    {effect === 'off' ? <span className={s.duration}>{time}</span>
                      : <QueueVisual effect={effect} playing={playing && animate && !drag} />}
                    <QueueProgress active={visible && !artworkOnly} />
                  </>
                ) : (
                  <div className={s.trailing}>
                    <span className={s.duration} data-tip={time === '—' ? 'Длительность неизвестна' : undefined}>{time}</span>
                    {available && index !== pos + 1 && (
                      <IconButton className={s.next} size={28}
                        label="Воспроизвести следующим" title="Воспроизвести следующим · Shift + Enter"
                        onClick={e => { e.stopPropagation(); activate(index, true) }}>
                        {nextIcon}
                      </IconButton>
                    )}
                    <IconButton className={s.remove} size={28}
                      label="Убрать из очереди" onClick={(e) => {
                      e.stopPropagation()
                      const live = usePlayer.getState().queue
                      if (!live || live.order !== order || live.pos === index || drag) return
                      capture()
                      const removed = removeFromQueue(index)
                      if (removed) {
                        let undone = false
                        toast(`Убрано: ${t.title}`, 'removed', {
                          label: 'Отменить',
                          run: () => {
                            if (undone) return
                            undone = true
                            restoreRemovedTrack(removed)
                          },
                        })
                      }
                      if (!e.detail) focusRow(Math.min(index, count - 2))
                    }}>
                      {removeIcon}
                    </IconButton>
                  </div>
                )}
              </li>
            </Fragment>
          )
        })}
        {end < count && <li aria-hidden style={{ height: queueOffset(count, pos) - queueOffset(end, pos) }} />}
        {!upcoming && <li className={s.end}>{mix ? 'Ищем треки для продолжения микса…' : 'Конец очереди'}</li>}
      </ol>
    </>
  )
}
