import { useQueries } from '@tanstack/react-query'
import { ArrowRight, CircleAlert, LayoutList, ListMusic, Plus, RotateCw, Search, SearchX } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { SERVICES, useService } from '../app/service'
import { useChrome } from '../app/chrome'
import { useRouter } from '../app/router'
import { useSession } from '../app/session'
import { Artwork } from '../components/Artwork'
import { TrackListSkeleton } from '../components/cards'
import { ServiceLogo } from '../components/ServiceLogo'
import { Button, Spinner } from '../components/controls'
import { TrackList } from '../components/TrackList'
import { pluralRu } from '../lib/format'
import { useDebounced } from '../lib/hooks'
import { mergeSearchResults } from '../lib/search'
import {
  searchKeys,
  searchServiceRich,
  type UnifiedArtist,
  type UnifiedCollection,
  type UnifiedServicePage,
} from '../lib/serviceSearch'
import { useScSession } from '../sc/session'
import { useSpotifySession } from '../spotify/session'
import type { ServiceId, Track } from '../vk/models'
import s from './UnifiedSearch.module.css'

const PREVIEW = 3
const focusInput = () => document.getElementById('global-search')?.focus()
const describe = (n: number) => n + ' ' + pluralRu(n, 'трек', 'трека', 'треков')

/** Keep the text field, source filters and virtualized lists reachable without tabbing through every row action. */
function navigate(e: KeyboardEvent<HTMLDivElement>) {
  if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return
  const target = e.target as HTMLElement
  const root = e.currentTarget
  const isFilter = target.matches('[data-source]')
  const isRow = target.matches('[role="row"][tabindex]')
  if (!isFilter && !isRow) return
  const filters = Array.from(root.querySelectorAll<HTMLElement>('[data-source]'))
  let next: HTMLElement | null | undefined
  if (e.key === 'Escape') next = document.getElementById('global-search')
  else if (isFilter && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
    const i = filters.indexOf(target)
    next = e.key === 'Home' ? filters[0] : e.key === 'End' ? filters.at(-1) :
      filters[(i + filters.length + (e.key === 'ArrowRight' ? 1 : -1)) % filters.length]
  } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    const rows = Array.from(root.querySelectorAll<HTMLElement>('[role="row"][tabindex]:not([data-disabled])'))
    const i = rows.indexOf(target)
    next = e.key === 'ArrowDown' ? rows[i + 1] : isFilter ? document.getElementById('global-search')
      : rows[i - 1] ?? root.querySelector<HTMLElement>('[data-search-entry]')
  }
  if (!next) return
  e.preventDefault()
  e.stopPropagation()
  next.focus({ preventScroll: true })
  next.scrollIntoView({ block: 'nearest' })
}

function openUnifiedArtist(a: UnifiedArtist) {
  const push = useRouter.getState().push
  if (a.service === 'vk') push({ name: 'artist', id: String(a.id), artist: a.name })
  else if (a.service === 'sc') push({ name: 'sc-user', id: Number(a.id), title: a.name })
  else if (a.service === 'spotify') push({ name: 'spotify-artist', id: String(a.id), title: a.name })
  else push({ name: 'yt-channel', id: String(a.id), title: a.name })
}

function openUnifiedCollection(c: UnifiedCollection) {
  const push = useRouter.getState().push
  const pl = c.playlist
  if (c.service === 'vk') push({ name: 'playlist', ownerId: pl.ownerId, id: pl.id, accessKey: pl.accessKey })
  else if (c.service === 'sc') push({ name: 'sc-playlist', id: pl.id, urn: pl.urn, title: pl.title })
  else if (c.service === 'spotify' && pl.spotifyId) {
    push({ name: 'spotify-playlist', id: pl.spotifyId, kind: c.kind, title: pl.title })
  } else if (c.service === 'youtube' && pl.youtubeId) {
    push({ name: 'yt-playlist', id: pl.youtubeId, title: pl.title })
  }
}

export function UnifiedSearch({ q, filter }: { q: string; filter?: ServiceId }) {
  const setTitle = useChrome((s) => s.setTitle)
  useEffect(() => setTitle('Поиск'), [setTitle])
  const available: Record<ServiceId, boolean> = {
    vk: useSession((s) => s.phase === 'ready'),
    sc: useScSession((s) => s.phase === 'signed-in'),
    spotify: useSpotifySession((s) => s.phase === 'signed-in' && !s.regionBlocked),
    // YouTube supports guest search without sign-in.
    youtube: true,
  }
  const select = (filter: ServiceId | null) => {
    const { route, replace } = useRouter.getState()
    if (route.name === 'all-search' && route.filter !== (filter ?? undefined)) {
      replace({ name: 'all-search', q: route.q, filter: filter ?? undefined })
    }
  }
  return <SearchResults q={q} available={available} selected={filter} select={select} />
}

interface ExtraPagesState {
  term: string
  byService: Partial<Record<ServiceId, { tracks: Track[]; nextCursor?: string | number; loading?: boolean }>>
}

function SearchResults({ q, available, selected, select }: {
  q: string
  available: Record<ServiceId, boolean>
  selected?: ServiceId
  select: (filter: ServiceId | null) => void
}) {
  const [mixed, setMixed] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const term = useDebounced(q.trim(), 300)
  const ready = term.length >= 2 && term === q.trim()
  const sources = SERVICES.filter((svc) => available[svc.id])
  const active = selected && available[selected] ? selected : null
  const [extra, setExtra] = useState<ExtraPagesState>({ term: '', byService: {} })
  useEffect(() => {
    setExtra({ term, byService: {} })
  }, [term])
  useEffect(() => {
    if (selected && !active) select(null)
  }, [selected, active, select])

  const queries = useQueries({
    queries: sources.map(({ id }) => ({
      queryKey: [searchKeys[id], 'rich', term],
      queryFn: async (): Promise<UnifiedServicePage> => {
        const res = await searchServiceRich(id, term)
        return { ...res, tracks: mergeSearchResults([res.tracks]) }
      },
      enabled: ready,
      retry: false,
      staleTime: 30_000,
    })),
  })

  const extraFor = (id: ServiceId) => (extra.term === term ? extra.byService[id] : undefined)

  const groups = sources.map(({ id }, i) => {
    const base = queries[i]?.data?.tracks ?? []
    const added = extraFor(id)?.tracks ?? []
    return added.length ? mergeSearchResults([base, added]) : base
  })
  const nextCursorOf = (id: ServiceId, i: number) => {
    const ext = extraFor(id)
    if (ext) return ext.nextCursor
    return queries[i]?.data?.nextCursor
  }

  const loadMoreFor = async (id: ServiceId, i: number) => {
    const cursor = nextCursorOf(id, i)
    if (cursor === undefined) return
    if (extraFor(id)?.loading) return
    const reqTerm = term
    setExtra((prev) => {
      const cur = prev.term === reqTerm ? prev.byService[id] : undefined
      return {
        term: reqTerm,
        byService: {
          ...(prev.term === reqTerm ? prev.byService : {}),
          [id]: { tracks: cur?.tracks ?? [], nextCursor: cursor, loading: true },
        },
      }
    })
    try {
      const page = await searchServiceRich(id, reqTerm, cursor)
      setExtra((prev) => {
        if (prev.term !== reqTerm) return prev
        const cur = prev.byService[id]
        return {
          term: reqTerm,
          byService: {
            ...prev.byService,
            [id]: {
              tracks: mergeSearchResults([cur?.tracks ?? [], page.tracks]),
              nextCursor: page.nextCursor,
              loading: false,
            },
          },
        }
      })
    } catch {
      setExtra((prev) => {
        if (prev.term !== reqTerm) return prev
        const cur = prev.byService[id]
        return {
          term: reqTerm,
          byService: {
            ...prev.byService,
            [id]: { tracks: cur?.tracks ?? [], nextCursor: cursor, loading: false },
          },
        }
      })
    }
  }

  const activeIdx = active ? sources.findIndex((x) => x.id === active) : -1
  const results = queries.filter((_, i) => !active || sources[i].id === active)
  const tracks = active && activeIdx >= 0 ? groups[activeIdx]! : mergeSearchResults(groups)
  const artists = useMemo(() => {
    const out: UnifiedArtist[] = []
    const seen = new Set<string>()
    for (let i = 0; i < sources.length; i++) {
      if (active && sources[i].id !== active) continue
      for (const a of queries[i]?.data?.artists ?? []) {
        if (seen.has(a.key)) continue
        seen.add(a.key)
        out.push(a)
      }
    }
    return out.slice(0, active ? 12 : 10)
  }, [active, queries, sources])
  const collections = useMemo(() => {
    const out: UnifiedCollection[] = []
    const seen = new Set<string>()
    for (let i = 0; i < sources.length; i++) {
      if (active && sources[i].id !== active) continue
      for (const c of queries[i]?.data?.collections ?? []) {
        if (seen.has(c.key)) continue
        seen.add(c.key)
        out.push(c)
      }
    }
    return out.slice(0, active ? 14 : 12)
  }, [active, queries, sources])

  const pending = results.some((x) => x.isFetching)
  const failed = results.filter((r) => r.isError).length
  const incoming = q.trim().length >= 2
  const waiting = incoming && (!ready || pending)
  const byService = !active && sources.length > 1 && !mixed
  const hasAnything = tracks.length > 0 || artists.length > 0 || collections.length > 0
  const introTitle = !sources.length ? 'Подключите площадку' : !incoming ? 'Что послушаем?'
    : failed ? 'На доступных площадках ничего нет' : 'Ничего не нашлось'
  const summary = !sources.length ? 'Нет подключённых площадок' : !incoming
    ? q.trim() ? 'Введите ещё один символ' : ''
    : !ready || pending && !hasAnything ? 'Ищем музыку…'
    : !hasAnything && failed === results.length ? 'Поиск недоступен'
    : describe(tracks.length)
  const meta = { kind: 'list' as const, label: 'Поиск · ' + term }
  const fail = (i: number) => {
    const result = queries[i]
    const { name, id } = sources[i]
    return <div key={id} className={s.retry} role="status">
      <CircleAlert size={16} aria-hidden />
      <span>{name}: {result.data?.tracks.length ? 'не удалось обновить список' : 'не удалось загрузить треки'}</span>
      <button type="button" disabled={result.isFetching} onClick={() => void result.refetch()}>
        <RotateCw size={14} aria-hidden />Повторить
      </button>
    </div>
  }

  const activeCursor = active && activeIdx >= 0 ? nextCursorOf(active, activeIdx) : undefined
  const activeLoadingMore = active ? Boolean(extraFor(active)?.loading) : false

  return (
    <div ref={root} id="unified-search" className={s.page} onKeyDown={navigate}>
      <header className={s.heading}>
        <div className={s.titles}>
          <h1 data-tip={incoming ? q.trim() : undefined}>{incoming ? q.trim() : 'Вся музыка'}</h1>
          <div className={s.detail} role="status">
            {summary}
            {waiting && <Spinner size={12} />}
          </div>
        </div>
        {sources.length > 1 && !active && incoming && (
          <div className={s.view} role="group" aria-label="Вид результатов">
            <button type="button" aria-label="По площадкам" data-tip="По площадкам" aria-pressed={!mixed} onClick={() => setMixed(false)}>
              <LayoutList size={17} aria-hidden /><span>По площадкам</span>
            </button>
            <button type="button" aria-label="Общий список" data-tip="Общий список" aria-pressed={mixed} onClick={() => setMixed(true)}>
              <ListMusic size={17} aria-hidden /><span>Общий список</span>
            </button>
          </div>
        )}
      </header>
      <div className={s.filters} role="group" aria-label="Результаты по площадкам">
        {!!sources.length && <button type="button" aria-pressed={!active} data-source="all" data-search-entry={!active || undefined}
          onClick={() => select(null)}>Все</button>}
        {SERVICES.map(({ id, name, color }, index) => {
          const i = sources.findIndex((x) => x.id === id)
          const connected = i >= 0
          const hint = connected ? name : 'Подключить ' + name
          return (
            <button type="button" key={id} data-source={id} style={{ '--source': color } as CSSProperties}
              data-search-entry={(!sources.length && !index) || id === active || undefined}
              aria-label={hint} data-tip={hint} aria-pressed={connected ? id === active : undefined}
              onClick={() => connected ? select(id) : useService.getState().select(id)}>
              <ServiceLogo id={id} size={17} />
              <span>{name}</span>
              {!connected ? <Plus size={15} aria-hidden /> : ready ? <span className={s.count}>
                {queries[i].isFetching ? <Spinner size={12} /> : queries[i].isError && !groups[i].length ? '!' : groups[i].length}
              </span> : null}
            </button>
          )
        })}
      </div>
      {ready && queries.map((query, i) => query.isError && (!active || sources[i].id === active) && fail(i))}
      {!sources.length || !incoming || (!waiting && !hasAnything && failed < results.length) ? (
        <div className={s.message}>
          <div className={s.orbit}>
            {!sources.length ? <Plus size={25} aria-hidden /> : incoming ? <SearchX size={25} aria-hidden /> : <Search size={25} aria-hidden />}
          </div>
          <h2>{introTitle}</h2>
          {!sources.length && <p>Выберите сервис выше, чтобы подключить его.</p>}
          {!!sources.length && <button type="button" onClick={active && incoming ? () => select(null) : focusInput}>
            {active && incoming ? 'Все площадки' : incoming ? 'Изменить запрос' : 'Начать поиск'}
            <ArrowRight size={15} aria-hidden />
          </button>}
        </div>
      ) : !ready || pending && !hasAnything ? (
        <div role="status" aria-label="Загружаем результаты"><TrackListSkeleton rows={5} /></div>
      ) : !hasAnything ? null : (
        <>
          {artists.length > 0 && (
            <section className={s.entitySection} aria-label="Исполнители и каналы">
              <h2 className={s.entityHeading}>Исполнители и каналы</h2>
              <div className={s.entityStrip}>
                {artists.map((a) => (
                  <button key={a.key} type="button" className={s.entityCard} onClick={() => openUnifiedArtist(a)}>
                    <span className={s.entityAvatar}>
                      <Artwork src={a.avatar} size={46} radius={23} seed={a.name} />
                      <ServiceLogo id={a.service} size={14} className={s.entityBadge} />
                    </span>
                    <span className={s.entityMeta}>
                      <span className={`${s.entityTitle} truncate`}>{a.name}</span>
                      {a.subtitle && <span className={`${s.entitySub} truncate`}>{a.subtitle}</span>}
                    </span>
                  </button>
                ))}
              </div>
            </section>
          )}
          {collections.length > 0 && (
            <section className={s.entitySection} aria-label="Альбомы и плейлисты">
              <h2 className={s.entityHeading}>Альбомы и плейлисты</h2>
              <div className={s.entityStrip}>
                {collections.map((c) => (
                  <button key={c.key} type="button" className={s.entityCard} onClick={() => openUnifiedCollection(c)}>
                    <span className={s.entityAvatar}>
                      <Artwork src={c.cover} size={46} radius={9} seed={c.title} />
                      <ServiceLogo id={c.service} size={14} className={s.entityBadge} />
                    </span>
                    <span className={s.entityMeta}>
                      <span className={`${s.entityTitle} truncate`}>{c.title}</span>
                      {c.subtitle && <span className={`${s.entitySub} truncate`}>{c.subtitle}</span>}
                    </span>
                  </button>
                ))}
              </div>
            </section>
          )}
          {tracks.length > 0 && (byService ? (
            <div className={s.groups}>
              {sources.map(({ id, name, color }, i) => {
                const list = groups[i]
                const loading = queries[i].isFetching
                if (!list.length && !loading) return null
                return (
                  <section className={s.group} key={id} aria-label={name} style={{ '--source': color } as CSSProperties}>
                    <div className={s.groupHeading}>
                      <ServiceLogo id={id} size={22} />
                      <h2>{name}</h2>
                      {loading ? <Spinner size={14} /> : list.length > PREVIEW && (
                        <button type="button" aria-label={'Все треки: ' + name}
                          onClick={() => {
                            select(id)
                            requestAnimationFrame(() => root.current?.querySelector<HTMLElement>('[data-search-entry]')?.focus())
                          }}>
                          Все {list.length}<ArrowRight size={15} aria-hidden />
                        </button>
                      )}
                    </div>
                    {list.length ? <TrackList tracks={list.slice(0, PREVIEW)} showAlbum={false} showHeader={false}
                      queueSource={tracks} queueMeta={meta} /> : <TrackListSkeleton rows={2} />}
                  </section>
                )
              })}
            </div>
          ) : (
            <>
              <TrackList tracks={tracks} markService={!active && sources.length > 1}
                showAlbum={tracks.some((track) => !!track.album?.title)} queueMeta={meta} />
              {active && activeIdx >= 0 && activeCursor !== undefined && (
                <div className={s.loadMoreWrap}>
                  <Button variant="gray" disabled={activeLoadingMore} onClick={() => void loadMoreFor(active, activeIdx)}>
                    {activeLoadingMore ? <Spinner size={15} /> : <Plus size={15} />} Показать ещё
                  </Button>
                </div>
              )}
              {!active && sources.some((src, i) => nextCursorOf(src.id, i) !== undefined) && (
                <div className={s.loadMoreWrap}>
                  {sources.map((src, i) => {
                    const cursor = nextCursorOf(src.id, i)
                    if (cursor === undefined) return null
                    const busy = Boolean(extraFor(src.id)?.loading)
                    return (
                      <Button key={src.id} variant="gray" disabled={busy} onClick={() => void loadMoreFor(src.id, i)}>
                        {busy ? <Spinner size={14} /> : <Plus size={14} />} Ещё в {src.name}
                      </Button>
                    )
                  })}
                </div>
              )}
            </>
          ))}
        </>
      )}
    </div>
  )
}
