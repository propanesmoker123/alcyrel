import { Check, Clock3, ListFilter, ListPlus, Shuffle, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { SERVICES } from '../app/service'
import { useSheet } from '../app/sheetStore'
import { choiceIndex } from '../lib/choiceNavigation'
import { Artwork } from '../components/Artwork'
import { ActionButton, Button } from '../components/controls'
import { EmptyState } from '../components/cards'
import { IconPlay } from '../components/Icons'
import { PageHeader } from '../components/PageHeader'
import { ServiceLogo } from '../components/ServiceLogo'
import { TrackList } from '../components/TrackList'
import { trackCount, trackOrders } from '../player/shelf'
import { usePlayer } from '../player/store'
import { serviceOf, type ServiceId, type Track } from '../vk/models'
import { useYtLocal } from '../youtube/localStore'
import { ShelfBar, ShelfResult, useTrackView } from './ShelfBar'
import s from './pages.module.css'
import r from './Recent.module.css'

const RECENT_FILTER_KEY = 'nocturne:recent-filter:v1'
type RecentServiceFilter = Record<ServiceId, boolean>
const DEFAULT_FILTER: RecentServiceFilter = { vk: true, sc: true, spotify: true, youtube: true }

function loadRecentFilter(): RecentServiceFilter {
  try {
    const raw = (globalThis as { localStorage?: Storage }).localStorage?.getItem(RECENT_FILTER_KEY)
    if (!raw) return DEFAULT_FILTER
    const parsed = JSON.parse(raw) as Partial<RecentServiceFilter> | null
    if (!parsed || typeof parsed !== 'object') return DEFAULT_FILTER
    return {
      vk: typeof parsed.vk === 'boolean' ? parsed.vk : true,
      sc: typeof parsed.sc === 'boolean' ? parsed.sc : true,
      spotify: typeof parsed.spotify === 'boolean' ? parsed.spotify : true,
      youtube: typeof parsed.youtube === 'boolean' ? parsed.youtube : true,
    }
  } catch {
    return DEFAULT_FILTER
  }
}

function saveRecentFilter(filter: RecentServiceFilter): void {
  try {
    ;(globalThis as { localStorage?: Storage }).localStorage?.setItem(RECENT_FILTER_KEY, JSON.stringify(filter))
  } catch {}
}

function clearHistory() {
  useSheet.getState().open({
    kind: 'confirm', title: 'Очистить недавние треки?', confirmLabel: 'Очистить', danger: true,
    message: 'История всех площадок исчезнет с этого устройства. Плейлисты и статистика сохранятся.',
    onConfirm: () => usePlayer.getState().clearHistory(),
  })
}

function Services({ history, filter, apply }: {
  history: Track[]
  filter: RecentServiceFilter
  apply: (next: RecentServiceFilter) => void
}) {
  const tiles = useMemo(() => SERVICES.map(info => {
    const art: Track[] = []
    let count = 0
    for (const track of history) {
      if (serviceOf(track) !== info.id) continue
      count++
      if (art.length < 3) art.push(track)
    }
    return { ...info, count, art }
  }), [history])

  const [cursor, setCursor] = useState(0)
  const enabled = tiles.filter(tile => filter[tile.id]).length
  const solo = (id: ServiceId) => {
    if (enabled === 1 && filter[id]) { apply(DEFAULT_FILTER); return }
    apply({ vk: id === 'vk', sc: id === 'sc', spotify: id === 'spotify', youtube: id === 'youtube' })
  }
  const browse = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-service-toggle]'))
    const rows = buttons.map(b => b.parentElement?.offsetTop)
    const columns = rows.findIndex(top => top !== rows[0])
    let next = choiceIndex(event.key, cursor, buttons.length)
    if (columns > 0) {
      if (event.key === 'ArrowUp') next = (cursor - columns + buttons.length) % buttons.length
      if (event.key === 'ArrowDown') next = (cursor + columns) % buttons.length
    }
    if (next === null) return
    event.preventDefault()
    event.stopPropagation()
    buttons[next]?.focus()
  }

  return (
    <div className={s.recentFilters}>
      <div className={s.serviceFilters} role="group" aria-label="Фильтр по площадкам" onKeyDown={browse}>
        {tiles.map(({ id, name, color, count, art }, index) => {
          const on = filter[id]
          const only = on && enabled === 1
          const shortcut = only ? 'Показать все площадки' : 'Только ' + name
          return (
            <div className={s.serviceTile + ' ' + r.slot} key={id} style={{ '--ring': color, '--i': index } as CSSProperties}
              data-on={on || undefined} data-solo={only || undefined} data-empty={!count || undefined}>
              <button type="button" className={r.tile} data-service-toggle={id}
                aria-pressed={on} aria-label={name + ', ' + trackCount(count)} tabIndex={cursor === index ? 0 : -1}
                data-tip={(on ? 'Скрыть ' : 'Показать ') + name + ' · Shift+Enter — ' + shortcut.toLowerCase()}
                onFocus={() => setCursor(index)} onKeyDown={event => {
                  if (!event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.key !== 'Enter') return
                  event.preventDefault()
                  event.stopPropagation()
                  if (!event.repeat) solo(id)
                }}
                onClick={event => event.shiftKey ? solo(id) : apply({ ...filter, [id]: !on })}>
                <span className={s.tileLogo + ' ' + r.logo}><ServiceLogo id={id} size={30} tone="dark" /></span>
                <span className={s.tileCheck + ' ' + r.check} aria-hidden>{on && <Check size={12} strokeWidth={3} />}</span>
                <strong>{name}</strong>
                <span className={s.tileCount}>{count ? trackCount(count) : 'Нет треков'}</span>
                <span className={s.tileArt + ' ' + r.art} aria-hidden>
                  {on && art.map((t, i) => <Artwork src={t.cover?.s} size={27} radius={6} seed={t.key} key={t.key + ':' + i} />)}
                </span>
              </button>
              <button type="button" aria-label={'Только ' + name} data-tip={shortcut + ' · Shift+Enter'}
                aria-pressed={only} onFocus={() => setCursor(index)} tabIndex={cursor === index ? 0 : -1}
                onClick={() => solo(id)} className={r.solo}>
                <ListFilter size={16} strokeWidth={2} aria-hidden />
              </button>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function Recent() {
  const history = usePlayer(p => p.history)
  const ytLocalHistoryCount = useYtLocal(y => y.history.length)
  const [filter, setFilter] = useState<RecentServiceFilter>(loadRecentFilter)
  const page = useRef<HTMLDivElement>(null)
  const filtered = useMemo(() => history.filter(t => filter[serviceOf(t)]), [history, filter])
  const all = SERVICES.every(svc => filter[svc.id])
  const view = useTrackView(filtered)
  const { visible, busy, count, term, duration, setOrder, setQuery } = view
  useEffect(() => {
    if (!history.length) {
      setQuery('')
      setOrder('source')
    }
  }, [history.length, setOrder, setQuery])
  const apply = (next: RecentServiceFilter) => {
    setFilter(next)
    saveRecentFilter(next)
  }
  const meta = { kind: 'list' as const, label: 'Недавние' }
  const listen = (shuffle: boolean) => {
    if (!busy && count) usePlayer.getState().playList(visible, 0, { shuffle, source: meta })
  }
  const allServices = () => {
    apply(DEFAULT_FILTER)
    page.current?.querySelector<HTMLButtonElement>('[data-service-toggle][tabindex="0"]')?.focus({ preventScroll: true })
  }
  const label = term ? 'Найдено: ' + trackCount(count) : all ? trackCount(history.length)
    : 'Показано ' + count.toLocaleString('ru') + ' из ' + history.length.toLocaleString('ru')
  return (
    <div className={r.page} ref={page} onKeyDown={view.onKey}>
      <PageHeader navigation title="Недавние" subtitle={history.length > 0 && (busy ? 'Ищем…' : <>
        {label}{duration && <span data-tip="Суммарная длительность треков"> · {duration}</span>}
      </>)} actions={(history.length > 0 || ytLocalHistoryCount > 0) && <>
        {history.length > 0 && <>
          <ActionButton primary label="Слушать" data-local-play disabled={!count}
            onClick={() => listen(false)}>
            <IconPlay size={16} aria-hidden />
          </ActionButton>
          <ActionButton label="Перемешать" disabled={!count}
            onClick={() => listen(true)}>
            <Shuffle size={17} aria-hidden />
          </ActionButton>
          <ActionButton label="Сохранить подборку в плейлист" aria-haspopup="dialog" disabled={!count}
            onClick={() => { if (!busy && count) useSheet.getState().open({ kind: 'save-queue', tracks: visible }) }}>
            <ListPlus size={19} />
          </ActionButton>
        </>}
        <ActionButton label="Очистить историю" title="Очистить историю всех площадок" aria-haspopup="dialog" onClick={clearHistory}>
          <Trash2 size={17} />
        </ActionButton>
      </>} />
      {!history.length ? (
        <EmptyState
          icon={<Clock3 size={26} />}
          title="История пуста"
          text={ytLocalHistoryCount > 0 ? `В локальной истории YouTube ещё ${trackCount(ytLocalHistoryCount)} — её можно очистить кнопкой выше.` : undefined}
        />
      ) : <>
        <Services history={history} filter={filter} apply={apply} />
        <ShelfBar search={view} label="Поиск в недавних" placeholder="Трек, исполнитель или версия"
          orders={trackOrders} order={view.order} onOrder={view.setOrder}
          enter={() => page.current?.querySelector<HTMLButtonElement>('[data-local-play]')?.focus()}>
          {!all && !!filtered.length && <button type="button" className={s.showAll + ' ' + r.reset} onClick={allServices}>Все площадки</button>}
        </ShelfBar>
        {!filtered.length ? (
          <EmptyState icon={<Clock3 size={26} />} title="Нет треков по выбранному фильтру"
            action={<Button variant="tinted" onClick={allServices}>Показать все площадки</Button>} />
        ) : !count ? (
          <ShelfResult search={view} message={all ? 'Проверьте название трека или имя исполнителя.' : 'Можно изменить запрос или включить другие площадки.'} />
        ) : (
          <TrackList tracks={visible} queueSource={visible} queueMeta={meta} markService />
        )}
      </>}
    </div>
  )
}
