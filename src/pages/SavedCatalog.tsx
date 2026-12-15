import { ChevronLeft, ChevronRight, Disc3, ListMusic, Music2 } from 'lucide-react'
import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type RefObject } from 'react'
import { useRouter } from '../app/router'
import { Artwork } from '../components/Artwork'
import { EmptyState } from '../components/cards'
import { IconPlay } from '../components/Icons'
import { PageHeader } from '../components/PageHeader'
import type { LocalPlaylist } from '../player/localPlaylists'
import { unpackTracks } from '../player/savedQueue'
import {
  orderPlaylists, playlistCount, playlistDate, playlistOrders, runningTime, songCaption, trackCount,
  type PlaylistOrder, type ShelfHit,
} from '../player/shelf'
import { usePlayer } from '../player/store'
import { ShelfBar, ShelfResult, useShelfSearch } from './ShelfBar'
import p from './personal.module.css'
import s from './SavedCatalog.module.css'

export function playlistSource(list: LocalPlaylist) {
  return { kind: 'list' as const, label: list.title, localPlaylistId: list.id }
}

export function sleeveColor(id: string) {
  const tones = ['#9393dc', '#8fbaab', '#bc91bf', '#6baecc', '#c69997', '#8ea7d7', '#ae9bd2']
  const hash = Array.from(id).reduce((n, ch) => (n * 31 + ch.charCodeAt(0)) >>> 0, 0)
  return { '--sleeve': tones[hash % tones.length] } as CSSProperties
}

export function Sleeve({ list, large }: { list: LocalPlaylist; large?: boolean }) {
  // The index need not be zero after a reorder. Use the first surviving song.
  const first = list.tracks[0]
  const cover = first?.artworkIndex === undefined ? first?.cover : list.artwork?.[first.artworkIndex]
  const src = [cover?.m, cover?.s].find(v => typeof v === 'string' && v.length > 0)
  return (
    <div className={s.sleeve} data-large={large || undefined} aria-hidden>
      <span className={s.record} />
      {src ? <Artwork size="100%" src={src} seed={list.id} className={s.art} radius={large ? 17 : 11} />
        : <span className={s.abstract}><Disc3 size={large ? 44 : 26} strokeWidth={1.4} /></span>}
    </div>
  )
}

const size = 12

function Cards({ visible, hits, grid }: {
  visible: LocalPlaylist[]
  hits: ShelfHit[] | null
  grid: RefObject<HTMLDivElement | null>
}) {
  const [cursor, setCursor] = useState(0)
  const pending = useRef<number | null>(null)
  const count = visible.length
  const stop = Math.min(cursor, count - 1)
  const page = Math.floor(stop / size)
  const first = page * size
  const last = Math.min(first + size, count)
  const pages = Math.ceil(count / size)
  const info = useMemo(() => visible.slice(first, last).map(list => ({
    list, time: runningTime(list.tracks), date: playlistDate(list.createdAt),
  })), [first, last, visible])
  const goto = (target: number) => {
    const next = Math.max(0, Math.min(target, count - 1))
    if (next === stop) return
    pending.current = next
    setCursor(next)
  }
  useLayoutEffect(() => {
    if (pending.current === null) return
    pending.current = null
    const button = grid.current?.querySelector<HTMLButtonElement>('[data-open-at="' + stop + '"]')
    button?.focus({ preventScroll: true })
    button?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [stop, grid])
  const navigate = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const k = event.key
    const vertical = k === 'ArrowUp' || k === 'ArrowDown'
    const columns = vertical ? getComputedStyle(event.currentTarget).gridTemplateColumns.split(' ').length : 1
    const target = k === 'Home' ? 0 : k === 'End' ? count - 1 :
      k === 'PageDown' ? stop + size : k === 'PageUp' ? stop - size :
      k === 'ArrowUp' || k === 'ArrowLeft' ? stop - columns :
      k === 'ArrowDown' || k === 'ArrowRight' ? stop + columns : null
    if (target === null) return
    event.preventDefault()
    event.stopPropagation()
    goto(target)
  }
  return (
    <>
      {pages > 1 && <div className={s.pagination} role="group" aria-label="Страницы плейлистов">
        <span role="status">{first + 1}–{last} из {count.toLocaleString('ru')}</span>
        <button type="button" aria-disabled={!page} title="Предыдущая страница" aria-label="Предыдущая страница"
          onClick={() => { if (page) setCursor(first - size) }}><ChevronLeft size={17} aria-hidden /></button>
        <button type="button" aria-disabled={page + 1 === pages} title="Следующая страница" aria-label="Следующая страница"
          onClick={() => { if (page + 1 < pages) setCursor(first + size) }}><ChevronRight size={17} aria-hidden /></button>
      </div>}
      <div className={p.group + ' ' + s.cards} ref={grid} role="group" aria-label="Сохранённые плейлисты" onKeyDown={navigate}>
        {info.map(({ list, time, date }, i) => {
          const index = first + i
          const record = hits?.[index]?.song
          const example = record ? songCaption(record) : ''
          const title = list.title.trim() || 'Без названия'
          const meta = [trackCount(list.tracks.length), time].filter(Boolean).join(' · ')
          const tab = stop === index ? 0 : -1
          return (
            <div className={s.card} key={list.id + ':' + index} style={sleeveColor(list.id)} onFocus={() => setCursor(index)}>
              <button type="button" className={p.playlist + ' ' + s.open} data-open-at={index} tabIndex={tab}
                aria-label={['Открыть «' + title + '»', meta, example || date].filter(Boolean).join(', ')}
                title={title + (example ? ' · ' + example : '')}
                onClick={() => useRouter.getState().push({ name: 'saved-queues', id: list.id })}>
                <Sleeve list={list} />
                <span className={s.caption}>
                  <strong dir="auto">{title}</strong>
                  <small>{meta}</small>
                  {example ? <small className={s.hint}><Music2 size={12} aria-hidden /><span dir="auto">{example}</span></small>
                    : date && <small className={s.date}>{date}</small>}
                </span>
              </button>
              {!!list.tracks.length && <button type="button" className={s.play} tabIndex={tab}
                aria-label={'Слушать «' + title + '»'} title={'Слушать «' + title + '»'}
                onClick={() => usePlayer.getState().playList(unpackTracks(list), 0, { shuffle: false, source: playlistSource(list) })}>
                <IconPlay size={14} />
              </button>}
            </div>
          )
        })}
      </div>
    </>
  )
}

export function SavedCatalog({ lists }: { lists: LocalPlaylist[] }) {
  const [order, setOrder] = useState<PlaylistOrder>('source')
  const ordered = useMemo(() => orderPlaylists(lists, order), [lists, order])
  const search = useShelfSearch(ordered)
  const grid = useRef<HTMLDivElement>(null)
  return (
    <div className={s.catalog} onKeyDown={search.onKey}>
      <PageHeader title="Мои плейлисты" subtitle={lists.length ? playlistCount(lists.length) + ' на этом устройстве' : undefined} />
      {!lists.length ? <EmptyState icon={<ListMusic size={26} />} title="Здесь появятся ваши подборки"
        text="Откройте очередь в «Сейчас играет» и нажмите «Сохранить очередь в плейлист»." /> : <>
        <ShelfBar search={search} label="Поиск по плейлистам" placeholder="Плейлист, трек или исполнитель"
          order={order} orders={playlistOrders} onOrder={setOrder}
          enter={() => grid.current?.querySelector<HTMLButtonElement>('[data-open-at][tabindex="0"]')?.focus()} />
        {search.count ? <Cards key={order + ':' + search.term} visible={search.visible} hits={search.hits} grid={grid} />
          : <ShelfResult search={search} message="Попробуйте название плейлиста, трека или имя исполнителя." />}
      </>}
    </div>
  )
}
