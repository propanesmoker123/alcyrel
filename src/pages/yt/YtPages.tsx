import { useInfiniteQuery } from '@tanstack/react-query'
import { Bell, Check, ChevronLeft, ChevronRight, CircleAlert, Film, Puzzle, RefreshCw, Search, Shuffle, SlidersHorizontal, X } from 'lucide-react'
import { Children, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useChrome } from '../../app/chrome'
import { useRouter } from '../../app/router'
import { ScrollerContext } from '../../app/scroller'
import { toast } from '../../app/toast'
import { Carousel, EmptyState, Section } from '../../components/cards'
import { ActionButton, Button, Spinner } from '../../components/controls'
import { ServiceImage } from '../../components/Artwork'
import { ExpandableSearch } from '../../components/ExpandableSearch'
import { IconPlay } from '../../components/Icons'
import { PageHeader } from '../../components/PageHeader'
import { SearchHeader, SearchPrompt } from '../../components/SearchResults'
import { useHorizontalScroll } from '../../components/HScroll'
import { ServiceLogo } from '../../components/ServiceLogo'
import { ServiceSignIn } from '../../components/ServiceSignIn'
import signInCss from '../../components/ServiceSignIn.module.css'
import { filterTracks } from '../../lib/format'
import { bridgeWaitingText, useExtensionBridge } from '../../onboarding/store'
import { usePlayer } from '../../player/store'
import { useUi } from '../../app/ui'
import type { Playlist, Track } from '../../vk/models'
import {
  DEFAULT_YT_SEARCH_FILTERS,
  getHomeFeed,
  getSection,
  searchYouTube,
  setYouTubeChannelSubscribed,
  type YtSearchFilters,
} from '../../youtube/api'
import { useYtLocal } from '../../youtube/localStore'
import { useYtSession } from '../../youtube/session'
import type { YtChannelItem, YtChip } from '../../youtube/types'
import s from './yt.module.css'
import { YtChannelCard, YtPlaylistCard, YtVideoCard } from './YtVideoCard'

export type YtYouTab = 'channel' | 'history' | 'playlists' | 'watch-later' | 'liked' | 'your-videos'

const YOU_TABS: { id: YtYouTab; label: string }[] = [
  { id: 'channel', label: 'Мой канал' },
  { id: 'history', label: 'История' },
  { id: 'playlists', label: 'Плейлисты' },
  { id: 'watch-later', label: 'Смотреть позже' },
  { id: 'liked', label: 'Понравившиеся' },
  { id: 'your-videos', label: 'Ваши видео' },
]

function dedupeTracks(lists: Track[][]): Track[] {
  const seen = new Set<string>()
  const out: Track[] = []
  for (const arr of lists) {
    for (const t of arr) {
      if (seen.has(t.key)) continue
      seen.add(t.key)
      out.push(t)
    }
  }
  return out
}

function dedupePlaylists(lists: Playlist[][]): Playlist[] {
  const seen = new Set<string>()
  const out: Playlist[] = []
  for (const arr of lists) {
    for (const pl of arr) {
      const k = pl.youtubeId ?? String(pl.id)
      if (seen.has(k)) continue
      seen.add(k)
      out.push(pl)
    }
  }
  return out
}

/**
 * Responsive 16:9 video grid. When `trimOrphans` is enabled (while more pages can still load),
 * measures the live CSS column count and trims any trailing partial row so every visible row stays full.
 */
function YtVideoGrid({
  items,
  sourceLabel,
  trimOrphans = false,
  hideChannel = false,
}: {
  items: Track[]
  sourceLabel: string
  trimOrphans?: boolean
  hideChannel?: boolean
}) {
  const gridRef = useRef<HTMLDivElement>(null)
  const [cols, setCols] = useState(0)

  useLayoutEffect(() => {
    if (!trimOrphans) return
    const el = gridRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const measure = () => {
      const tpl = getComputedStyle(el).gridTemplateColumns
      const count = tpl ? tpl.trim().split(/\s+/).filter(Boolean).length : 0
      if (count > 0) setCols((prev) => (prev === count ? prev : count))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [trimOrphans, items.length])

  let visible = items
  if (trimOrphans && cols > 1 && items.length > cols * 2) {
    const remainder = items.length % cols
    if (remainder !== 0) {
      visible = items.slice(0, items.length - remainder)
    }
  }

  return (
    <div ref={gridRef} className={s.videoGrid}>
      {visible.map((track, idx) => (
        <YtVideoCard
          key={track.key}
          track={track}
          list={items}
          index={idx}
          sourceLabel={sourceLabel}
          hideChannel={hideChannel}
        />
      ))}
    </div>
  )
}

function InfiniteLoadFooter({
  hasNextPage,
  isFetchingNextPage,
  itemCount,
  onLoadMore,
}: {
  hasNextPage: boolean
  isFetchingNextPage: boolean
  itemCount: number
  onLoadMore(): void
}) {
  const scrollerRef = useContext(ScrollerContext)
  const sentinelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!hasNextPage || isFetchingNextPage) return
    const el = sentinelRef.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    let triggered = false
    const io = new IntersectionObserver(
      (entries) => {
        if (triggered) return
        if (entries.some((e) => e.isIntersecting)) {
          triggered = true
          onLoadMore()
        }
      },
      {
        root: scrollerRef?.current ?? null,
        rootMargin: '760px 0px',
      },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [hasNextPage, isFetchingNextPage, itemCount, onLoadMore, scrollerRef])

  if (!hasNextPage && !isFetchingNextPage) return null

  return (
    <div ref={sentinelRef} className={s.loadMoreFooter}>
      {isFetchingNextPage ? (
        <span className={s.loadMoreStatus}>
          <Spinner size={18} /> Загружаем ещё видео…
        </span>
      ) : (
        <Button onClick={onLoadMore}>Показать ещё</Button>
      )}
    </div>
  )
}

export function YtGate({ children }: { children: ReactNode }) {
  const phase = useYtSession((x) => x.phase)
  if (phase !== 'signed-in') return <YtSignIn checking={phase === 'checking'} />
  return <>{children}</>
}

export function YtSignIn({ checking = false }: { checking?: boolean }) {
  const pairing = useExtensionBridge((x) => x.pairing)
  const extensionOnline = useExtensionBridge((x) => x.extensionOnline || x.browserConfirmation)
  const error = useExtensionBridge((x) => x.error)
  const ytOutcome = useExtensionBridge((x) => x.outcomes.youtube)
  const { signInYouTube, cancelPairing, openWebStore } = useExtensionBridge.getState()
  const [slowCheck, setSlowCheck] = useState(false)
  const pairingHint = useExtensionBridge(bridgeWaitingText)

  useEffect(() => {
    if (!checking) {
      setSlowCheck(false)
      return
    }
    const timer = window.setTimeout(() => setSlowCheck(true), 6000)
    return () => window.clearTimeout(timer)
  }, [checking])

  if (checking) {
    return (
      <ServiceSignIn service="youtube">
        {pairing ? (
          <>
            <p role="status">
              <Spinner size={15} /> {pairingHint}
            </p>
            <Button onClick={() => void cancelPairing()}>Отменить</Button>
            {!extensionOnline && (
              <button type="button" className={signInCss.helpLink} onClick={() => void openWebStore()}>
                <Puzzle size={15} strokeWidth={2} />
                <span>Установить расширение</span>
              </button>
            )}
          </>
        ) : (
          <>
            <p role="status">
              <Spinner size={15} />{' '}
              {slowCheck ? 'Синхронизируем сессию с Alcyrel Мост…' : 'Проверяем подключение YouTube…'}
            </p>
            {slowCheck && (
              <Button onClick={() => void signInYouTube()}>
                Войти через Chrome
              </Button>
            )}
          </>
        )}
      </ServiceSignIn>
    )
  }

  const errText = error || (ytOutcome?.status === 'error' ? ytOutcome.error : null)
  const notSignedInHint = !errText && ytOutcome?.status === 'not-signed-in'

  return (
    <ServiceSignIn service="youtube">
      {pairing ? (
        <>
          <p role="status">
            <Spinner size={15} /> {pairingHint}
          </p>
          <Button onClick={() => void cancelPairing()}>Отменить</Button>
          {!extensionOnline && (
            <button type="button" className={signInCss.helpLink} onClick={() => void openWebStore()}>
              <Puzzle size={15} strokeWidth={2} />
              <span>Установить расширение</span>
            </button>
          )}
        </>
      ) : (
        <>
          <Button variant="primary" size="lg" onClick={() => void signInYouTube()}>
            Войти через Chrome
          </Button>
          <button type="button" className={signInCss.helpLink} onClick={() => void openWebStore()}>
            <Puzzle size={15} strokeWidth={2} />
            <span>Установить расширение</span>
          </button>
          {notSignedInHint && <p role="status">Сначала войдите на youtube.com в браузере</p>}
          {errText && <p role="alert">{errText}</p>}
        </>
      )}
    </ServiceSignIn>
  )
}

function VideoPlaceholder({ label }: { label: string }) {
  return (
    <div className={s.videoGrid} role="status" aria-label={label} aria-busy="true">
      {Array.from({ length: 6 }, (_, i) => <div key={i} className={s.placeholder} aria-hidden="true"><span /></div>)}
    </div>
  )
}

function VideoProblem({ error, retry }: { error: unknown; retry(): void }) {
  return (
    <EmptyState
      icon={<CircleAlert size={25} />}
      title="Не удалось загрузить YouTube"
      text={error instanceof Error ? error.message : 'Проверьте подключение и попробуйте ещё раз.'}
      action={<Button onClick={retry}><RefreshCw size={15} /> Повторить</Button>}
    />
  )
}

function sortIndex(chips: YtChip[], id: string) {
  const match = id === 'default' ? -1 : chips.findIndex(chip => chip.id === id)
  return match >= 0 ? match : Math.max(0, chips.findIndex(chip => chip.selected))
}

function ChipStrip({ label, children }: { label: string; children: ReactNode }) {
  const strip = useRef<HTMLDivElement>(null)
  const { edges, page, refresh } = useHorizontalScroll(strip)
  useLayoutEffect(() => {
    refresh()
    const el = strip.current
    const active = el?.querySelector<HTMLButtonElement>('[aria-selected="true"]')
    if (active && el && !el.matches(':focus-within')) {
      const offset = active.getBoundingClientRect().left - el.getBoundingClientRect().left
      if (offset < 0 || offset + active.offsetWidth > el.clientWidth) {
        el.scrollLeft += offset - (el.clientWidth - active.offsetWidth) / 2
      }
    }
  }, [children, refresh])
  return (
    <div className={s.chipRow}>
      <div
        ref={strip}
        className={s.chipsBar}
        data-wrap={Children.count(children) <= 12 || undefined}
        role="tablist"
        aria-label={label}
        data-left={!edges.start || undefined}
        data-right={!edges.end || undefined}
        onKeyDown={(e) => {
          if (e.metaKey || e.ctrlKey || e.altKey) return
          const tabs = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
          const from = tabs.indexOf(e.target as HTMLButtonElement)
          const target = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1
            : e.key === 'ArrowLeft' ? (from + tabs.length - 1) % tabs.length
            : e.key === 'ArrowRight' ? (from + 1) % tabs.length : -1
          if (target < 0 || from < 0) return
          e.preventDefault()
          e.stopPropagation()
          tabs[target].focus()
        }}
      >
        {children}
      </div>
      {!edges.start && <button className={s.chipPrev} type="button" aria-label="Предыдущие категории" onClick={() => page(-1)}><ChevronLeft size={16} /></button>}
      {!edges.end && <button className={s.chipNext} type="button" aria-label="Следующие категории" onClick={() => page(1)}><ChevronRight size={16} /></button>}
    </div>
  )
}

function YtHomeBody() {
  const [selectedChip, setSelectedChip] = useState<{
    id: string
    continuation?: string | null
    queryFallback?: string | null
    label: string
  }>({ id: 'music', label: 'Музыка' })

  const ytUser = useYtSession((x) => x.user)

  const q = useInfiniteQuery({
    queryKey: ['yt-home', ytUser?.channelId ?? 'guest', selectedChip.id, selectedChip.continuation ?? ''],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      getHomeFeed({
        chipId: selectedChip.id,
        continuation: pageParam ?? selectedChip.continuation,
        queryFallback: selectedChip.queryFallback,
      }),
    getNextPageParam: (lastPage, allPages) => {
      const next = lastPage.continuation
      if (!next) return undefined
      if (allPages.slice(0, -1).some((p) => p.continuation === next)) return undefined
      return next
    },
    staleTime: 3 * 60_000,
  })

  const firstPage = q.data?.pages[0]
  const offered: YtChip[] = firstPage?.chips?.length
    ? firstPage.chips
    : [
        { id: 'music', label: 'Музыка', selected: selectedChip.id === 'music' },
        { id: 'all', label: 'Все', selected: selectedChip.id === 'all' },
      ]

  // Some continuations omit categories. Keep the selected button mounted and
  // keyboard-reachable while its new feed loads, even if the response omits it.
  const chips = offered.some(chip => chip.id === selectedChip.id)
    ? offered : [{ ...selectedChip, selected: true }, ...offered]

  const { mainVideos, namedShelves } = useMemo(() => {
    if (!q.data?.pages.length) return { mainVideos: [] as Track[], namedShelves: [] as { title: string; items: Track[] }[] }
    const seen = new Set<string>()
    const main: Track[] = []
    const shelfMap = new Map<string, Track[]>()
    const addUnique = (arr: Track[], target: Track[]) => {
      for (const t of arr) {
        if (seen.has(t.key)) continue
        seen.add(t.key)
        target.push(t)
      }
    }
    for (const page of q.data.pages) {
      if (page.items.length) addUnique(page.items, main)
      for (const sh of page.shelves) {
        const title = sh.title?.trim()
        if (!title) {
          addUnique(sh.items, main)
        } else {
          let bucket = shelfMap.get(title)
          if (!bucket) {
            bucket = []
            shelfMap.set(title, bucket)
          }
          addUnique(sh.items, bucket)
        }
      }
    }
    const shelves = Array.from(shelfMap.entries())
      .filter(([, items]) => items.length > 0)
      .map(([title, items]) => ({ title, items }))
    return { mainVideos: main, namedShelves: shelves }
  }, [q.data?.pages])
  const totalHomeVideos = mainVideos.length + namedShelves.reduce((n, sh) => n + sh.items.length, 0)

  const pickChip = (chip: YtChip) => {
    setSelectedChip({
      id: chip.id,
      continuation: chip.continuation,
      queryFallback: chip.queryFallback,
      label: chip.label,
    })
  }

  return (
    <div className={s.page}>
      <PageHeader navigation title="Главная" />
      <ChipStrip label="Категории YouTube">
        {chips.map((chip) => {
          const active = chip.id === selectedChip.id
          return (
            <button
              key={chip.id}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              className={s.chip}
              data-active={active || undefined}
              onClick={() => pickChip(chip)}
            >
              {chip.label}
            </button>
          )
        })}
      </ChipStrip>

      {q.isLoading && <VideoPlaceholder label="Загружаем подборку YouTube" />}
      {q.isError && <VideoProblem error={q.error} retry={() => void q.refetch()} />}

      {!q.isLoading && !q.isError && (
        <>
          {totalHomeVideos > 0 ? (
            <>
              {mainVideos.length > 0 && (
                <YtVideoGrid
                  items={mainVideos}
                  sourceLabel={`YouTube · ${selectedChip.label}`}
                  trimOrphans={Boolean(q.hasNextPage) && namedShelves.length === 0}
                />
              )}
              {namedShelves.map((shelf) => (
                <Section key={shelf.title} title={shelf.title}>
                  <YtVideoGrid
                    items={shelf.items}
                    sourceLabel={`YouTube · ${shelf.title}`}
                  />
                </Section>
              ))}
              <InfiniteLoadFooter
                hasNextPage={Boolean(q.hasNextPage)}
                isFetchingNextPage={q.isFetchingNextPage}
                itemCount={totalHomeVideos}
                onLoadMore={() => void q.fetchNextPage()}
              />
            </>
          ) : (
            <EmptyState icon={<Film size={26} />} title="В этой категории пока пусто" />
          )}
        </>
      )}
    </div>
  )
}

export function YtHome() {
  return <YtHomeBody />
}

const SEARCH_FILTER_GROUPS: {
  key: keyof YtSearchFilters
  label: string
  options: { value: string; label: string }[]
}[] = [
  {
    key: 'sort',
    label: 'Упорядочить',
    options: [
      { value: 'relevance', label: 'По релевантности' },
      { value: 'date', label: 'По дате загрузки' },
      { value: 'views', label: 'По просмотрам' },
      { value: 'rating', label: 'По рейтингу' },
    ],
  },
  {
    key: 'uploadDate',
    label: 'Дата загрузки',
    options: [
      { value: 'any', label: 'За всё время' },
      { value: 'hour', label: 'За час' },
      { value: 'today', label: 'Сегодня' },
      { value: 'week', label: 'За неделю' },
      { value: 'month', label: 'За месяц' },
      { value: 'year', label: 'За год' },
    ],
  },
  {
    key: 'duration',
    label: 'Длительность',
    options: [
      { value: 'any', label: 'Любая' },
      { value: 'short', label: 'До 4 мин' },
      { value: 'medium', label: '4–20 мин' },
      { value: 'long', label: 'Более 20 мин' },
    ],
  },
  {
    key: 'itemType',
    label: 'Тип',
    options: [
      { value: 'all', label: 'Все' },
      { value: 'video', label: 'Видео' },
      { value: 'channel', label: 'Каналы' },
      { value: 'playlist', label: 'Плейлисты' },
    ],
  },
]

function YtSearchFiltersBar({
  value,
  onChange,
}: {
  value: YtSearchFilters
  onChange(next: YtSearchFilters): void
}) {
  const [open, setOpen] = useState(false)
  const typeGroup = SEARCH_FILTER_GROUPS.find((group) => group.key === 'itemType')!
  const activeCount = (Object.keys(DEFAULT_YT_SEARCH_FILTERS) as (keyof YtSearchFilters)[]).filter(
    (k) => value[k] !== DEFAULT_YT_SEARCH_FILTERS[k],
  ).length

  return (
    <div className={s.filtersWrap}>
      <div className={s.filtersTop}>
        <div className={s.quickTypes} role="group" aria-label="Тип результата">
          {typeGroup.options.map((option) => (
            <button
              key={option.value}
              type="button"
              className={s.chip}
              aria-pressed={value.itemType === option.value}
              data-active={value.itemType === option.value || undefined}
              onClick={() => onChange({ ...value, itemType: option.value as YtSearchFilters['itemType'] })}
            >
              {option.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className={s.filtersToggle}
          data-open={open || undefined}
          aria-expanded={open}
          aria-controls="yt-advanced-filters"
          onClick={() => setOpen((v) => !v)}
        >
          <SlidersHorizontal size={15} strokeWidth={2.1} />
          <span>Фильтры</span>
          {activeCount > 0 && <span className={s.filtersBadge}>{activeCount}</span>}
        </button>
        {activeCount > 0 && (
          <button type="button" className={s.filtersReset} onClick={() => onChange(DEFAULT_YT_SEARCH_FILTERS)}>
            <X size={13} strokeWidth={2.4} /> Сбросить
          </button>
        )}
      </div>
      <div id="yt-advanced-filters" className={s.filtersPanel} data-open={open || undefined} aria-hidden={!open}>
        <div className={s.filtersPanelInner}>
          {SEARCH_FILTER_GROUPS.filter((group) => group.key !== 'itemType').map((group) => (
            <div key={group.key} className={s.filterGroup} role="group" aria-label={group.label}>
              <div className={s.filterGroupLabel}>{group.label}</div>
              <div className={s.filterOptions}>
                {group.options.map((opt) => {
                  const active = value[group.key] === opt.value
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      tabIndex={open ? 0 : -1}
                      className={s.filterPill}
                      data-active={active || undefined}
                      aria-pressed={active}
                      onClick={() => onChange({ ...value, [group.key]: opt.value } as YtSearchFilters)}
                    >
                      {opt.label}
                    </button>
                  )
                })}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function YtSearchPageBody({ q: query }: { q: string }) {
  const trimmed = query.trim()
  const [filters, setFilters] = useState<YtSearchFilters>(DEFAULT_YT_SEARCH_FILTERS)
  const res = useInfiniteQuery({
    queryKey: ['yt-search', trimmed, filters.sort, filters.uploadDate, filters.duration, filters.itemType],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => searchYouTube(trimmed, pageParam, filters),
    getNextPageParam: (lastPage, allPages) => {
      const next = lastPage.continuation
      if (!next) return undefined
      if (allPages.slice(0, -1).some((p) => p.continuation === next)) return undefined
      return next
    },
    enabled: trimmed.length > 0,
    staleTime: 2 * 60_000,
  })

  const channels = useMemo(() => {
    if (!res.data?.pages) return []
    const seen = new Set<string>()
    const out: YtChannelItem[] = []
    for (const page of res.data.pages) {
      for (const ch of page.channels) {
        if (seen.has(ch.id)) continue
        seen.add(ch.id)
        out.push(ch)
      }
    }
    return out
  }, [res.data?.pages])
  const playlists = useMemo(
    () => (res.data?.pages ? dedupePlaylists(res.data.pages.map((p) => p.playlists)) : []),
    [res.data?.pages],
  )
  const videos = useMemo(
    () => (res.data?.pages ? dedupeTracks(res.data.pages.map((p) => p.videos)) : []),
    [res.data?.pages],
  )
  const onlyChannels = filters.itemType === 'channel'
  const onlyPlaylists = filters.itemType === 'playlist'
  const nothingFound = videos.length === 0 && channels.length === 0 && playlists.length === 0
  const loadMore = (
    <InfiniteLoadFooter
      hasNextPage={Boolean(res.hasNextPage)}
      isFetchingNextPage={res.isFetchingNextPage}
      itemCount={videos.length + channels.length + playlists.length}
      onLoadMore={() => void res.fetchNextPage()}
    />
  )

  return (
    <div className={s.page}>
      <SearchHeader service="YouTube" term={trimmed} />

      {trimmed && <YtSearchFiltersBar value={filters} onChange={setFilters} />}

      {!trimmed && <SearchPrompt />}
      {trimmed && res.isLoading && <VideoPlaceholder label="Ищем на YouTube" />}
      {trimmed && res.isError && <VideoProblem error={res.error} retry={() => void res.refetch()} />}
      {trimmed && res.data && nothingFound && !res.isError && (
        <EmptyState icon={<Search size={24} />} title="Ничего не найдено" />
      )}

      {trimmed && res.data && !nothingFound && onlyChannels && (
        <div className={s.feedBlock}>
          <div className={s.channelGrid}>
            {channels.map((ch) => (
              <YtChannelCard key={ch.id} channel={ch} />
            ))}
          </div>
          {loadMore}
        </div>
      )}

      {trimmed && res.data && !nothingFound && onlyPlaylists && (
        <div className={s.feedBlock}>
          <div className={s.playlistGrid}>
            {playlists.map((pl) => (
              <YtPlaylistCard key={pl.youtubeId ?? pl.id} playlist={pl} />
            ))}
          </div>
          {loadMore}
        </div>
      )}

      {trimmed && res.data && !nothingFound && !onlyChannels && !onlyPlaylists && (
        <>
          {channels.length > 0 && (
            <Section title="Каналы">
              <div className={s.channelStrip}>
                {channels.slice(0, 6).map((ch) => (
                  <YtChannelCard key={ch.id} channel={ch} />
                ))}
              </div>
            </Section>
          )}

          {playlists.length > 0 && (
            <Section title="Плейлисты и альбомы">
              <Carousel card={280}>
                {playlists.map((pl) => (
                  <YtPlaylistCard key={pl.youtubeId ?? pl.id} playlist={pl} />
                ))}
              </Carousel>
            </Section>
          )}

          {videos.length > 0 && (
            <div className={s.feedBlock}>
              <YtVideoGrid items={videos} sourceLabel={`Поиск: ${trimmed}`} trimOrphans={Boolean(res.hasNextPage)} />
              {loadMore}
            </div>
          )}
        </>
      )}
    </div>
  )
}

export function YtSearchPage(props: { q: string }) {
  return <YtSearchPageBody {...props} />
}

function YtYouPageBody({ tab }: { tab: YtYouTab }) {
  const replace = useRouter((r) => r.replace)
  const ytUser = useYtSession((x) => x.user)
  const setTitle = useChrome((c) => c.setTitle)
  const [sortChip, setSortChip] = useState<{ id: string; token: string | null }>({ id: 'default', token: null })

  useEffect(() => {
    setSortChip({ id: 'default', token: null })
  }, [tab, ytUser?.channelId])

  const q = useInfiniteQuery({
    queryKey: ['yt-section', tab, ytUser?.channelId ?? '', sortChip.id, sortChip.token ?? ''],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => getSection(tab, undefined, pageParam ?? sortChip.token),
    getNextPageParam: (lastPage, allPages) => {
      const next = lastPage.continuation
      if (!next) return undefined
      if (allPages.slice(0, -1).some((p) => p.continuation === next)) return undefined
      return next
    },
    staleTime: 60_000,
  })

  const savedChannelMeta = useRef<{
    forTab: string
    subtitle: string | null
    avatar: string | null
    banner: string | null
    chips: YtChip[]
  }>({ forTab: '', subtitle: null, avatar: null, banner: null, chips: [] })

  const p0 = q.data?.pages[0]
  if (p0 && (savedChannelMeta.current.forTab !== tab || sortChip.token === null)) {
    savedChannelMeta.current = {
      forTab: tab,
      subtitle: p0.subtitle ?? savedChannelMeta.current.subtitle,
      avatar: p0.avatar ?? savedChannelMeta.current.avatar,
      banner: p0.banner ?? savedChannelMeta.current.banner,
      chips: p0.chips.length > 0 ? p0.chips : savedChannelMeta.current.chips,
    }
  }

  const metaCache = savedChannelMeta.current.forTab === tab ? savedChannelMeta.current : null
  const tabMeta = YOU_TABS.find((t) => t.id === tab) ?? YOU_TABS[0]!
  const pageTitle =
    tab === 'channel'
      ? (p0?.title && p0.title !== 'Мой канал' ? p0.title : ytUser?.name ?? tabMeta.label)
      : tabMeta.label
  const heroSubtitle = (tab === 'channel' ? p0?.subtitle ?? metaCache?.subtitle : null) ?? ytUser?.handle ?? null
  const heroAvatar = ytUser?.avatar ?? p0?.avatar ?? metaCache?.avatar ?? null
  const heroBanner = tab === 'channel' ? (p0?.banner ?? metaCache?.banner ?? null) : null
  const sortChips = tab === 'channel' || tab === 'your-videos' ? (p0?.chips?.length ? p0.chips : (metaCache?.chips ?? [])) : []

  const activeSort = sortIndex(sortChips, sortChip.id)
  useEffect(() => setTitle(pageTitle), [pageTitle, setTitle])

  const videos = useMemo(
    () => (q.data?.pages ? dedupeTracks(q.data.pages.map((p) => p.videos)) : []),
    [q.data?.pages],
  )
  const playlists = useMemo(
    () => (q.data?.pages ? dedupePlaylists(q.data.pages.map((p) => p.playlists)) : []),
    [q.data?.pages],
  )

  return (
    <div className={s.page}>
      {heroBanner && (
        <div className={s.channelBannerWrap}>
          <ServiceImage className={s.channelBannerImg} src={heroBanner} alt="" referrerPolicy="no-referrer" />
        </div>
      )}
      {tab === 'channel' ? (
        <div className={s.heroHeader}>
          <div className={s.heroLeft}>
            {heroAvatar ? (
              <ServiceImage className={s.heroAvatar} src={heroAvatar} alt="" referrerPolicy="no-referrer" />
            ) : (
              <ServiceLogo id="youtube" size={40} tone="dark" shape="circle" />
            )}
            <div className={s.heroTitles}>
              <h1 className={s.heroTitle}>{pageTitle}</h1>
              {heroSubtitle && <div className={s.heroSub}>{heroSubtitle}</div>}
            </div>
          </div>
        </div>
      ) : <PageHeader navigation title={pageTitle} />}

      <ChipStrip label="Раздел Вы">
        {YOU_TABS.map((item) => {
          const active = item.id === tab
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              className={s.chip}
              data-active={active || undefined}
              onClick={() => replace({ name: 'yt-you', tab: item.id })}
            >
              {item.label}
            </button>
          )
        })}
      </ChipStrip>

      {sortChips.length > 1 && (
        <ChipStrip label="Сортировка видео канала">
          {sortChips.map((chip, idx) => {
            const active = idx === activeSort
            return (
              <button
                key={chip.id}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                className={s.chip}
                data-active={active || undefined}
                onClick={() =>
                  setSortChip({
                    id: idx === 0 ? 'default' : chip.id,
                    token: idx === 0 ? null : (chip.continuation ?? null),
                  })
                }
              >
                {chip.label}
              </button>
            )
          })}
        </ChipStrip>
      )}

      {q.isLoading && <VideoPlaceholder label={`Загружаем «${tabMeta.label}»`} />}
      {q.isError && <VideoProblem error={q.error} retry={() => void q.refetch()} />}

      {!q.isLoading && playlists.length > 0 && tab === 'playlists' && (
        <div className={s.playlistGrid}>
          {playlists.map((pl) => <YtPlaylistCard key={pl.youtubeId ?? pl.id} playlist={pl} />)}
        </div>
      )}
      {!q.isLoading && playlists.length > 0 && tab !== 'playlists' && (
        <Section title="Плейлисты">
          <Carousel card={280}>
            {playlists.map((pl) => (
              <YtPlaylistCard key={pl.youtubeId ?? pl.id} playlist={pl} />
            ))}
          </Carousel>
        </Section>
      )}

      {!q.isLoading && videos.length > 0 && (
        <>
          <YtVideoGrid
            items={videos}
            sourceLabel={tabMeta.label}
            trimOrphans={Boolean(q.hasNextPage)}
            hideChannel={tab === 'channel' || tab === 'your-videos'}
          />
          <InfiniteLoadFooter
            hasNextPage={Boolean(q.hasNextPage)}
            isFetchingNextPage={q.isFetchingNextPage}
            itemCount={videos.length}
            onLoadMore={() => void q.fetchNextPage()}
          />
        </>
      )}

      {!q.isLoading && !q.isError && videos.length === 0 && playlists.length === 0 && (
        <EmptyState
          icon={<Film size={26} />}
          title={tab === 'channel' || tab === 'your-videos' ? 'На вашем канале пока нет опубликованных видео' : `В разделе «${tabMeta.label}» пока нет видео`}
        />
      )}
    </div>
  )
}

export function YtYouPage(props: { tab: YtYouTab }) {
  return (
    <YtGate>
      <YtYouPageBody {...props} />
    </YtGate>
  )
}

function YtEntityPageBody({
  kind,
  id,
  fallbackTitle,
}: {
  kind: 'playlist-detail' | 'channel-detail'
  id: string
  fallbackTitle?: string
}) {
  const setTitle = useChrome((c) => c.setTitle)
  const [sortChip, setSortChip] = useState<{ id: string; token: string | null }>({ id: 'default', token: null })

  useEffect(() => {
    setSortChip({ id: 'default', token: null })
  }, [kind, id])

  const headQuery = useInfiniteQuery({
    queryKey: ['yt-entity', kind, id, sortChip.id, sortChip.token ?? ''],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => getSection(kind, id, pageParam ?? sortChip.token),
    getNextPageParam: (lastPage, allPages) => {
      const next = lastPage.continuation
      if (!next) return undefined
      if (allPages.slice(0, -1).some((p) => p.continuation === next)) return undefined
      return next
    },
    staleTime: 2 * 60_000,
  })

  // Remember channel header metadata & sort chips from the initial load so switching sort chips keeps the channel header intact
  const baseHeaderRef = useRef<{
    forId: string
    title: string | null
    subtitle: string | null
    avatar: string | null
    banner: string | null
    subscribed: boolean | null
    chips: YtChip[]
  }>({ forId: '', title: null, subtitle: null, avatar: null, banner: null, subscribed: null, chips: [] })

  const p0 = headQuery.data?.pages[0]
  if (p0 && (baseHeaderRef.current.forId !== id || sortChip.token === null)) {
    baseHeaderRef.current = {
      forId: id,
      title: p0.title || baseHeaderRef.current.title,
      subtitle: p0.subtitle ?? baseHeaderRef.current.subtitle,
      avatar: p0.avatar ?? baseHeaderRef.current.avatar,
      banner: p0.banner ?? baseHeaderRef.current.banner,
      subscribed: p0.subscribed ?? baseHeaderRef.current.subscribed,
      chips: p0.chips.length > 0 ? p0.chips : baseHeaderRef.current.chips,
    }
  }

  const savedHdr = baseHeaderRef.current.forId === id ? baseHeaderRef.current : null
  const title =
    (p0?.title ? p0.title : null) ||
    savedHdr?.title ||
    fallbackTitle ||
    (kind === 'playlist-detail' ? 'Плейлист YouTube' : 'Канал YouTube')
  const subtitle = p0?.subtitle ?? savedHdr?.subtitle ?? null
  const avatar = p0?.avatar ?? savedHdr?.avatar ?? null
  const banner = p0?.banner ?? savedHdr?.banner ?? null
  const serverSubscribed = p0?.subscribed ?? savedHdr?.subscribed ?? null
  const chips = p0?.chips?.length ? p0.chips : (savedHdr?.chips ?? [])
  const activeSort = sortIndex(chips, sortChip.id)

  const ytUser = useYtSession((x) => x.user)
  const ytSignedIn = useYtSession((x) => x.phase === 'signed-in')
  const localSubscribed = useYtLocal((x) => x.subscribedChannels[id])
  const isSubscribed = localSubscribed ?? serverSubscribed ?? false
  const isOwnChannel = Boolean(ytUser?.channelId && ytUser.channelId === id)
  const [subBusy, setSubBusy] = useState(false)
  const [filter, setFilter] = useState('')

  useEffect(() => {
    setFilter('')
  }, [kind, id])

  const toggleSubscribe = async () => {
    if (subBusy || kind !== 'channel-detail') return
    if (!ytSignedIn) {
      toast('Войдите в YouTube, чтобы подписываться на каналы', 'info')
      return
    }
    const next = !isSubscribed
    setSubBusy(true)
    try {
      await setYouTubeChannelSubscribed(id, next)
      toast(next ? `Вы подписались на «${title}»` : `Подписка на «${title}» отменена`, next ? 'added' : undefined)
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Не удалось изменить подписку', 'error')
    } finally {
      setSubBusy(false)
    }
  }

  useEffect(() => setTitle(title), [title, setTitle])

  const videos = useMemo(() => {
    if (!headQuery.data?.pages) return []
    const merged = dedupeTracks(headQuery.data.pages.map((p) => p.videos))
    if (kind === 'channel-detail') {
      return merged.map((v) => (!v.artist || v.artist === 'YouTube' ? { ...v, artist: title } : v))
    }
    return merged
  }, [headQuery.data?.pages, kind, title])

  const shownVideos = useMemo(
    () => (kind === 'playlist-detail' && filter.trim() ? filterTracks(videos, filter) : videos),
    [kind, videos, filter],
  )

  const playPlaylist = (shuffle: boolean) => {
    const playable = shownVideos.filter((v) => v.playable)
    if (!playable.length) return
    usePlayer.getState().playList(playable, 0, {
      shuffle,
      source: { kind: 'list', service: 'youtube', label: title },
    })
    const ui = useUi.getState()
    ui.setTab('queue')
    ui.openNowPlaying()
  }

  const playlists = useMemo(
    () => (headQuery.data?.pages ? dedupePlaylists(headQuery.data.pages.map((p) => p.playlists)) : []),
    [headQuery.data?.pages],
  )

  return (
    <div className={s.page}>
      {kind === 'channel-detail' ? (
        <div className={s.channelHero}>
          {banner && (
            <div className={s.channelBannerWrap}>
              <ServiceImage className={s.channelBannerImg} src={banner} alt="" referrerPolicy="no-referrer" />
            </div>
          )}
          <div className={s.channelHeroRow}>
            <div className={s.channelHeroIdentity}>
              {avatar ? (
                <ServiceImage className={s.channelHeroAvatar} src={avatar} alt="" referrerPolicy="no-referrer" />
              ) : (
                <ServiceLogo id="youtube" size={68} tone="dark" shape="circle" />
              )}
              <div className={s.heroTitles}>
                <h1 className={s.channelHeroTitle}>{title}</h1>
                {subtitle && <div className={s.channelHeroSub}>{subtitle}</div>}
              </div>
            </div>

            {!isOwnChannel && id.startsWith('UC') && (
              <div className={s.heroActions}>
                <button
                  type="button"
                  className={s.subscribeBtn}
                  data-subscribed={isSubscribed || undefined}
                  aria-pressed={isSubscribed}
                  disabled={subBusy}
                  onClick={() => void toggleSubscribe()}
                >
                  {isSubscribed ? (
                    <>
                      <Check size={15} strokeWidth={2.4} />
                      <span>Вы подписаны</span>
                    </>
                  ) : (
                    <>
                      <Bell size={15} strokeWidth={2.1} />
                      <span>Подписаться</span>
                    </>
                  )}
                </button>
              </div>
            )}
          </div>
        </div>
      ) : (
        <PageHeader
          title={title}
          subtitle={subtitle ?? undefined}
          actions={
            videos.length > 0 ? (
              <>
                <ExpandableSearch
                  label="Найти в плейлисте"
                  value={filter}
                  onChange={setFilter}
                  status={filter.trim() ? `${shownVideos.length} из ${videos.length}${headQuery.hasNextPage ? '+' : ''}` : ''}
                />
                <ActionButton primary label="Слушать всё" disabled={!shownVideos.length} onClick={() => playPlaylist(false)}>
                  <IconPlay size={16} aria-hidden />
                </ActionButton>
                <ActionButton label="Перемешать" disabled={!shownVideos.length} onClick={() => playPlaylist(true)}>
                  <Shuffle size={17} aria-hidden />
                </ActionButton>
              </>
            ) : undefined
          }
        />
      )}

      {chips.length > 1 && (
        <ChipStrip label="Сортировка видео">
          {chips.map((chip, idx) => {
            const active = idx === activeSort
            return (
              <button
                key={chip.id}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                className={s.chip}
                data-active={active || undefined}
                onClick={() =>
                  setSortChip({
                    id: idx === 0 ? 'default' : chip.id,
                    token: idx === 0 ? null : (chip.continuation ?? null),
                  })
                }
              >
                {chip.label}
              </button>
            )
          })}
        </ChipStrip>
      )}

      {headQuery.isLoading && <VideoPlaceholder label="Загружаем видео" />}
      {headQuery.isError && <VideoProblem error={headQuery.error} retry={() => void headQuery.refetch()} />}

      {!headQuery.isLoading && !headQuery.isError && (
        <>
          {playlists.length > 0 && (
            <Section title="Плейлисты">
              <Carousel card={280}>
                {playlists.map((pl) => (
                  <YtPlaylistCard key={pl.youtubeId ?? pl.id} playlist={pl} />
                ))}
              </Carousel>
            </Section>
          )}
          {videos.length > 0 ? (
            shownVideos.length > 0 ? (
              <>
                <YtVideoGrid
                  items={shownVideos}
                  sourceLabel={title}
                  trimOrphans={Boolean(headQuery.hasNextPage) && !filter.trim()}
                  hideChannel={kind === 'channel-detail'}
                />
                <InfiniteLoadFooter
                  hasNextPage={Boolean(headQuery.hasNextPage)}
                  isFetchingNextPage={headQuery.isFetchingNextPage}
                  itemCount={videos.length}
                  onLoadMore={() => void headQuery.fetchNextPage()}
                />
              </>
            ) : (
              <EmptyState
                title={headQuery.hasNextPage ? 'Ничего не найдено среди загруженных' : 'Совпадений нет'}
                text={headQuery.hasNextPage ? `Загружено ${videos.length} видео. Подгрузите следующие страницы или очистите фильтр.` : undefined}
                action={
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
                    {headQuery.hasNextPage && (
                      <Button
                        variant="primary"
                        disabled={headQuery.isFetchingNextPage}
                        onClick={() => void headQuery.fetchNextPage()}
                      >
                        {headQuery.isFetchingNextPage ? <Spinner size={15} /> : null}
                        {headQuery.isFetchingNextPage ? 'Загружаем…' : 'Загрузить ещё'}
                      </Button>
                    )}
                    <Button onClick={() => setFilter('')}>Очистить фильтр</Button>
                  </div>
                }
              />
            )
          ) : !playlists.length && <EmptyState icon={<Film size={26} />} title="Видео не найдены" />}
        </>
      )}
    </div>
  )
}

export function YtEntityPage(props: {
  kind: 'playlist-detail' | 'channel-detail'
  id: string
  fallbackTitle?: string
}) {
  return <YtEntityPageBody {...props} />
}
