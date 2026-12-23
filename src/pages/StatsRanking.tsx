import { ChevronDown, ChevronLeft, ChevronRight, Headphones, Mic2, Music2, Search, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { useService } from '../app/service'
import { Artwork } from '../components/Artwork'
import { useArtworkSrc } from '../lib/artworkProxy'
import { choiceIndex } from '../lib/choiceNavigation'
import { pluralRu } from '../lib/format'
import { runFind, type FindPlan } from '../lib/panelFind'
import { useWindowVisibility } from '../lib/windowVisibility'
import { rankedCoverLookup, rankedSongKey, type RecentArt } from '../player/listeningReport'
import { initials, rankingFindPlan, rankingPage, rankingPageSize, rankingTarget, type RankedEntry } from '../player/rankingFind'
import { useScSession } from '../sc/session'
import { useSpotifySession } from '../spotify/session'
import {
  getCachedArtistAvatar,
  normalizeArtistName,
  rankedArtistHistoryLookup,
  resolveArtistAvatarsBatch,
  selectArtistAvatarLayers,
  type ArtistHistoryInfo,
} from './artistAvatars'
import type { ListeningView } from './useListeningView'
import s from './Stats.module.css'

interface Props {
  view: ListeningView
  history: RecentArt
  onSearch: (q: string) => void
}

const n = (value: number) => value.toLocaleString('ru')
const plays = (value: number) => n(value) + ' ' + pluralRu(value, 'прослушивание', 'прослушивания', 'прослушиваний')

function useRankingMatches(rows: RankedEntry[], query: string) {
  const cache = useMemo(() => new WeakMap<RankedEntry, string>(), [rows])
  const plan = useMemo(() => rankingFindPlan(rows, query, cache), [rows, query, cache])
  const [results, setResults] = useState<{ plan: FindPlan; hits: number[] } | null>(null)
  useEffect(() => {
    if (!plan) { setResults(null); return }
    return runFind(plan, hits => setResults({ plan, hits }))
  }, [plan])
  const busy = !!plan && results?.plan !== plan
  const indices = results?.plan === plan ? results.hits : null
  return { busy, indices, count: busy ? 0 : indices?.length ?? rows.length }
}

function usePageCovers(history: RecentArt, rows: RankedEntry[], indices: number[] | null, start: number, end: number) {
  const visible = useWindowVisibility(state => state.visible)
  const preview = useMemo(() => {
    const songs: { artist: string; title: string }[] = []
    for (let n = start; n < end; n++) {
      const row = rows[indices?.[n] ?? n]
      if (row.title && row.artist) songs.push({ artist: row.artist, title: row.title })
    }
    const lookup = rankedCoverLookup(history, songs)
    const done = lookup.step()
    return { id: Symbol(), lookup, done, covers: done ? lookup.covers : new Map(lookup.covers) }
  }, [history, rows, indices, start, end])
  const [resolved, setResolved] = useState<{ id: symbol; covers: Map<string, string> }>()
  const ready = preview.done || resolved?.id === preview.id
  useEffect(() => {
    if (ready || !visible) return
    const { id, lookup } = preview
    let frame: number
    const scan = () => {
      const until = performance.now() + 2
      do {
        if (lookup.step()) {
          setResolved({ id, covers: lookup.covers })
          return
        }
      } while (performance.now() < until)
      frame = requestAnimationFrame(scan)
    }
    frame = requestAnimationFrame(scan)
    return () => cancelAnimationFrame(frame)
  }, [preview, ready, visible])
  // A replaced history, another page, or a new search cannot show stale covers.
  return resolved?.id === preview.id ? resolved.covers : preview.covers
}

function useArtistPageAvatars(
  enabled: boolean,
  history: RecentArt,
  rows: RankedEntry[],
  indices: number[] | null,
  start: number,
  end: number,
) {
  const visible = useWindowVisibility(state => state.visible)
  const activeService = useService(state => state.current)
  const spotifyReady = useSpotifySession(state => state.phase === 'signed-in' && !state.regionBlocked)
  const scReady = useScSession(state => state.phase === 'signed-in')

  const visibleArtists = useMemo(() => {
    if (!enabled) return [] as string[]
    const out: string[] = []
    for (let i = start; i < end; i++) {
      const row = rows[indices?.[i] ?? i]
      if (row && !row.title && row.artist) out.push(row.artist)
    }
    return out
  }, [enabled, rows, indices, start, end])

  const preview = useMemo(() => {
    if (!enabled || !visibleArtists.length) {
      return { id: Symbol(), lookup: null, done: true, entries: new Map<string, ArtistHistoryInfo>() }
    }
    const lookup = rankedArtistHistoryLookup(history, visibleArtists)
    const done = lookup.step()
    return { id: Symbol(), lookup, done, entries: done ? lookup.entries : new Map(lookup.entries) }
  }, [enabled, history, visibleArtists])

  const [resolvedHistory, setResolvedHistory] = useState<{ id: symbol; entries: Map<string, ArtistHistoryInfo> }>()
  const historyReady = preview.done || resolvedHistory?.id === preview.id

  useEffect(() => {
    if (!enabled || historyReady || !visible || !preview.lookup) return
    const { id, lookup } = preview
    let frame: number
    const scan = () => {
      const until = performance.now() + 2
      do {
        if (lookup.step()) {
          setResolvedHistory({ id, entries: lookup.entries })
          return
        }
      } while (performance.now() < until)
      frame = requestAnimationFrame(scan)
    }
    frame = requestAnimationFrame(scan)
    return () => cancelAnimationFrame(frame)
  }, [enabled, preview, historyReady, visible])

  const historyEntries = resolvedHistory?.id === preview.id ? resolvedHistory.entries : preview.entries
  const [photos, setPhotos] = useState<Map<string, string | null>>(() => new Map())

  useEffect(() => {
    if (!enabled || !visible || !historyReady || !visibleArtists.length) return
    const controller = new AbortController()
    const requests = visibleArtists.map(artist => ({
      artist,
      info: historyEntries.get(normalizeArtistName(artist)),
    }))
    void resolveArtistAvatarsBatch(requests, controller.signal, (key, url) => {
      setPhotos(prev => {
        if (prev.get(key) === url) return prev
        const next = new Map(prev)
        next.set(key, url)
        return next
      })
    })
    return () => controller.abort()
  }, [enabled, visible, historyReady, visibleArtists, historyEntries, activeService, spotifyReady, scReady])

  return {
    getPhoto(artist: string): string | null | undefined {
      const key = normalizeArtistName(artist)
      const cached = getCachedArtistAvatar(artist)
      if (cached !== undefined) return cached
      return photos.get(key)
    },
    getCover(artist: string): string | undefined {
      return historyEntries.get(normalizeArtistName(artist))?.cover
    },
  }
}

function ArtistMark({ artist }: { artist: string }) {
  const mark = initials(artist)
  const hues = [212, 280, 344, 172, 238, 317, 148, 193]
  const hash = (artist.charCodeAt(0) || 0) * 7 + artist.length
  return (
    <span className={s.artistMark} aria-hidden style={{ '--hue': hues[hash % hues.length] } as CSSProperties}>
      {mark || <Mic2 size={16} />}
    </span>
  )
}

function ArtistAvatar({ artist, photo, fallbackCover }: { artist: string; photo?: string | null; fallbackCover?: string }) {
  const [failed, setFailed] = useState<Record<string, true>>({})
  const [loaded, setLoaded] = useState<Record<string, true>>({})
  const resolvedPhoto = useArtworkSrc(photo)
  const resolvedCover = useArtworkSrc(fallbackCover)
  const { primary, underlay } = selectArtistAvatarLayers(resolvedPhoto, resolvedCover, failed, loaded)

  const markLoaded = (url: string) =>
    setLoaded(prev => {
      if (prev[url]) return prev
      const keys = Object.keys(prev)
      return keys.length >= 6 ? { [url]: true } : { ...prev, [url]: true }
    })

  const markFailed = (url: string) =>
    setFailed(prev => {
      if (prev[url]) return prev
      const keys = Object.keys(prev)
      return keys.length >= 6 ? { [url]: true } : { ...prev, [url]: true }
    })

  if (!primary) return <ArtistMark artist={artist} />

  const renderImg = (url: string) => (
    <img
      key={url}
      ref={el => {
        if (el?.complete && el.naturalWidth > 0 && !loaded[url]) markLoaded(url)
      }}
      src={url}
      alt=""
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      draggable={false}
      data-loaded={loaded[url] || undefined}
      onLoad={() => markLoaded(url)}
      onError={() => markFailed(url)}
    />
  )

  return (
    <span className={s.artistAvatar} aria-hidden>
      <ArtistMark artist={artist} />
      {underlay && renderImg(underlay)}
      {renderImg(primary)}
    </span>
  )
}

export function StatsRanking({ view, history, onSearch }: Props) {
  const { report: r, expanded, setExpanded } = view
  const [artists, showArtists] = useState(false)
  const source: RankedEntry[] = artists ? r.artists : r.songs
  const rows = useMemo(() => expanded ? source : source.slice(0, 5), [expanded, source])
  const distinct = artists ? r.distinctArtists : r.distinctSongs
  const input = useRef<HTMLInputElement>(null)
  const more = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const pending = useRef<number | null>(null)
  const focusInput = useRef(false)
  const [query, setQuery] = useState('')
  const [requested, setRequested] = useState(0)
  const [cursor, setCursor] = useState(0)
  const { indices, busy, count } = useRankingMatches(rows, expanded ? query : '')
  const { page, start, end, pages } = rankingPage(count, requested)
  const covers = usePageCovers(history, rows, indices, start, end)
  const artistAvatars = useArtistPageAvatars(artists, history, rows, indices, start, end)
  const stop = cursor >= start && cursor < end ? cursor : start

  const clear = (value = '') => {
    setQuery(value)
    setRequested(0)
    setCursor(0)
    pending.current = null
  }
  const toggle = () => {
    focusInput.current = !expanded
    if (expanded) more.current?.focus({ preventScroll: true })
    clear()
    setExpanded(!expanded)
  }
  const switchRanking = (value: boolean) => {
    if (artists === value) return
    showArtists(value)
    clear()
  }
  const focusResult = (next: number) => {
    const row = list.current?.querySelector<HTMLButtonElement>('[data-rank-at="' + next + '"]')
    if (!row) return false
    row.focus({ preventScroll: true })
    row.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    return true
  }
  const move = (next: number) => {
    if (next < 0 || next >= count) return
    if (!focusResult(next)) {
      pending.current = next
      setRequested(Math.floor(next / rankingPageSize))
    }
    setCursor(next)
  }
  useLayoutEffect(() => {
    if (expanded && focusInput.current) {
      focusInput.current = false
      input.current?.focus()
    }
    if (!busy && pending.current !== null) {
      focusResult(Math.min(count - 1, pending.current))
      pending.current = null
    }
  }, [start, count, busy, expanded])
  const onKey = (event: KeyboardEvent<HTMLElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return
    if (expanded && event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (query) { clear(); input.current?.focus() }
      else toggle()
      return
    }
    if (!(event.target instanceof HTMLElement)) return
    const index = Number(event.target.dataset.rankAt)
    if (!Number.isInteger(index)) return
    const next = rankingTarget(event.key, index, count)
    if (next === null) return
    event.preventDefault()
    event.stopPropagation()
    move(next)
  }
  const range = busy ? 'Ищем…' : !count ? 'Нет совпадений' :
    (count <= rankingPageSize ? n(count) : n(start + 1) + '–' + n(end) + ' из ' + n(count))
  return (
    <section className={s.panel + ' ' + s.top} aria-label="Рейтинг прослушиваний" onKeyDown={onKey}>
      <div className={s.head}>
        <h2>{expanded ? 'Рейтинг' : 'Мой топ'}
          {!expanded && distinct > rows.length && <small className={s.distinct}>{rows.length} из {n(distinct)}</small>}
        </h2>
        <div className={s.toggle} role="group" aria-label="Вид рейтинга" onKeyDown={event => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
          const next = choiceIndex(event.key, Number(artists), 2)
          if (next === null) return
          event.preventDefault()
          event.stopPropagation()
          event.currentTarget.querySelectorAll('button')[next]?.focus({ preventScroll: true })
          switchRanking(next === 1)
        }}>
          <button type="button" aria-pressed={!artists} tabIndex={artists ? -1 : 0} onClick={() => switchRanking(false)}>Треки</button>
          <button type="button" aria-pressed={artists} tabIndex={artists ? 0 : -1} onClick={() => switchRanking(true)}>Исполнители</button>
        </div>
      </div>
      {!!r.namedPlays && <div className={s.diversity}>
        <span>Разных треков <b>{n(r.distinctSongs)}</b></span>
        {!!r.distinctArtists && <span>Исполнителей <b>{n(r.distinctArtists)}</b></span>}
        {r.namedPlays <= r.plays && <span data-tip="Дополнительные прослушивания тех же названий у тех же исполнителей">
          Повторов <b>{n(r.namedPlays - r.distinctSongs)}</b>
        </span>}
        {(distinct > 5 || expanded) && <button type="button" ref={more} className={s.showAll} aria-expanded={expanded} onClick={toggle}>
          {expanded ? 'Только топ' : 'Весь рейтинг'}<ChevronDown size={15} aria-hidden />
        </button>}
      </div>}
      {expanded && rows.length > 0 && <div className={s.rankTools} role="search" aria-label="Поиск в рейтинге">
        <div className={s.rankField}>
          <Search size={16} aria-hidden />
          <input ref={input} value={query} aria-label="Поиск в рейтинге" spellCheck={false} autoComplete="off" maxLength={128}
            placeholder={artists ? 'Исполнитель или #место' : 'Трек, исполнитель или #место'}
            data-tip="Поиск в этом списке. Вниз — к результатам. Esc — очистить или свернуть."
            onChange={event => clear(event.target.value)} onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
              if (event.key !== 'Enter' && event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
              event.preventDefault()
              if (count && !event.repeat) move(event.key === 'ArrowUp' ? end - 1 : start)
            }} />
          {query && <button type="button" data-tip="Очистить" aria-label="Очистить поиск в рейтинге"
            onClick={() => { clear(); input.current?.focus() }}><X size={15} aria-hidden /></button>}
        </div>
        <div className={s.rankPager}>
          <span role="status" aria-atomic="true">{range}</span>
          <button type="button" aria-label="Предыдущая страница" data-tip="Предыдущая страница" aria-disabled={page <= 0}
            onClick={() => { if (page > 0) setRequested(page - 1) }}><ChevronLeft size={16} aria-hidden /></button>
          <button type="button" aria-label="Следующая страница" data-tip="Следующая страница" aria-disabled={page + 1 >= pages}
            onClick={() => { if (page + 1 < pages) setRequested(page + 1) }}><ChevronRight size={16} aria-hidden /></button>
        </div>
      </div>}
      {rows.length ? (
        <div className={s.ranking} ref={list} role="group" aria-label={artists ? 'Топ исполнителей' : 'Топ треков'} aria-busy={busy}>
          {Array.from({ length: end - start }, (_, offset) => {
            const position = start + offset
            const rank = indices?.[position] ?? position
            const item = rows[rank]
            const title = item.title ?? ''
            const q = [item.artist, title].filter(Boolean).join(' ')
            const key = rankedSongKey(item.artist, title)
            return (
              <button type="button" key={key} data-tip={'Найти ' + q} data-rank-at={position} data-first={rank === 0 || undefined}
                tabIndex={position === stop ? 0 : -1} onFocus={() => setCursor(position)}
                aria-label={n(rank + 1) + ' место. Найти: ' + q + '. ' + plays(item.plays)} onClick={() => onSearch(q)}>
                <span className={s.place} data-long={rank >= 999 || undefined}>{n(rank + 1)}</span>
                {title ? <Artwork className={s.rankCover} src={covers.get(key)} seed={key} size={38} radius={9} />
                  : <ArtistAvatar artist={item.artist} photo={artistAvatars.getPhoto(item.artist)} fallbackCover={artistAvatars.getCover(item.artist)} />}
                <span className={s.song}><strong dir="auto">{title || item.artist}</strong>
                  {title && item.artist && <small dir="auto">{item.artist}</small>}
                </span>
                <span className={s.rankBar} aria-hidden><i style={{ transform: 'scaleX(' + item.plays / rows[0].plays + ')' }} /></span>
                <span className={s.plays}>{plays(item.plays)}</span>
                <span className={s.playBadge}><Headphones size={14} aria-hidden />{n(item.plays)}</span>
                <Search className={s.rankAction} size={15} aria-hidden />
              </button>
            )
          })}
        </div>
      ) : <p className={s.waiting}><Music2 size={18} aria-hidden />За этот период рейтинга нет</p>}
    </section>
  )
}
