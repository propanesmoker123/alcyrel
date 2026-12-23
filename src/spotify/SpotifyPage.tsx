import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Check,
  Clock3,
  Compass,
  Copy,
  Disc3,
  Heart,
  ListMusic,
  LayoutGrid,
  Mic2,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Shuffle,
  Sparkles,
  Trash2,
  Users,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useChrome } from '../app/chrome'
import { showMenu } from '../app/menu'
import { useRouter } from '../app/router'
import { toast } from '../app/toast'
import { openTrackMenu, playlistMenuItems } from '../app/trackActions'
import { Artwork, ServiceImage } from '../components/Artwork'
import {
  CardsSkeleton,
  Carousel,
  EmptyState,
  MixHero,
  PlaylistCard,
  playPlaylist,
  Section,
  TrackListSkeleton,
} from '../components/cards'
import { ActionButton, Button, IconButton, PlaybackLoader, Spinner } from '../components/controls'
import { IconMore, IconPlay } from '../components/Icons'
import { PageHeader } from '../components/PageHeader'
import { ExpandableSearch } from '../components/ExpandableSearch'
import { SearchHeader, SearchPrompt, useResultScope } from '../components/SearchResults'
import { TrackList } from '../components/TrackList'
import { pickRealTrackCovers } from '../lib/covers'
import { filterTracks, formatLongDuration, formatPlaysShort, pluralRu } from '../lib/format'
import { useDebounced } from '../lib/hooks'
import p from '../pages/pages.module.css'
import { usePlayer } from '../player/store'
import type { Playlist, Track } from '../vk/models'
import * as spotify from './api'
import type { SpotifyBrowseCard, SpotifySpotlightItem, SpotifyUser } from './api'
import { buildSpotifyDiscoveryMix, getSpotifyMixRoll, nextSpotifyMixRoll } from './mix'
import { spKeys } from './queries'
import { isSpotifySignedOut, spotifyError, watchSpotifyPage } from './runtime'
import { useSpotifySession } from './session'
import { likedSummary, nextLikesOffset } from './likedTracks'
import { useSpotifyBrowserAccount } from './SpotifyBrowserAccount'
import { SpotifySignIn } from './SpotifySignIn'
import { ServiceSignIn } from '../components/ServiceSignIn'
import sp from './SpotifyPage.module.css'

function SpotifyErrorView({ title, error, onRetry }: { title: string; error: unknown; onRetry: () => void }) {
  const refresh = useSpotifySession((s) => s.refresh)
  const msg = spotifyError(error)
  const signedOut = isSpotifySignedOut(error)
  return (
    <div className={sp.emptyWrap}>
      <EmptyState
        icon={<Sparkles size={26} />}
        title={signedOut ? 'Нужно обновить сессию Spotify' : title}
        text={signedOut ? 'Срок действия веб-сессии Spotify истёк. Нажмите кнопку ниже для обновления.' : msg}
      />
      <div className={sp.emptyActions}>
        <Button
          variant="primary"
          onClick={() => {
            if (signedOut) {
              void refresh(true).then(() => {
                if (useSpotifySession.getState().phase === 'signed-in') onRetry()
              })
            } else {
              onRetry()
            }
          }}
        >
          <RefreshCw size={15} /> {signedOut ? 'Обновить сессию' : 'Повторить'}
        </Button>
      </div>
    </div>
  )
}

function SpArtistTile({ artist, grid = false }: { artist: SpotifyUser; grid?: boolean }) {
  const push = useRouter((r) => r.push)
  return (
    <button
      type="button"
      className={grid ? `${sp.artistCard} ${sp.artistCardGrid}` : sp.artistCard}
      onClick={() => push({ name: 'spotify-artist', id: artist.id, title: artist.name })}
    >
      <Artwork src={artist.avatar} size={136} radius={999} seed={artist.name} />
      <span className={`${sp.artistName} truncate`}>{artist.name}</span>
      <span className={sp.artistSub}>Исполнитель</span>
    </button>
  )
}

function SpSpotlightCard({ item }: { item: SpotifySpotlightItem }) {
  const push = useRouter((r) => r.push)
  const [busy, setBusy] = useState(false)
  const pl = item.playlist
  const open = () => push({ name: 'spotify-playlist', id: pl.spotifyId!, kind: pl.type, title: pl.title })
  const meta = pl.ownerName ? `${item.kindLabel} · ${pl.ownerName}` : item.kindLabel

  return (
    <div className={sp.spotlightItem}>
      <div
        className={sp.spotlightCard}
        role="link"
        tabIndex={0}
        aria-label={`${item.eyebrow}: ${pl.title}`}
        onClick={open}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            open()
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          showMenu(e, playlistMenuItems(pl, undefined))
        }}
      >
        {pl.cover && (
          <ServiceImage
            className={sp.spotlightBg}
            src={pl.cover}
            alt=""
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            draggable={false}
          />
        )}
        <div className={sp.spotlightScrim} aria-hidden="true" />
        <div className={sp.spotlightInner}>
          <div className={sp.spotlightHead}>
            <Artwork src={pl.cover} size={46} radius={8} seed={pl.title} />
            <div className={sp.spotlightMeta}>
              <div className={sp.spotlightTitle}>{pl.title}</div>
              <div className={sp.spotlightSub}>{meta}</div>
              {item.eyebrow !== 'Для тебя' && <div className={sp.spotlightSub} data-tip={item.eyebrow}>{item.eyebrow}</div>}
            </div>
          </div>
          <div className={sp.spotlightFoot}>
            <div className={sp.spotlightDesc}>
              {pl.description || (pl.type === 'album' && pl.year ? `Релиз · ${pl.year}` : '')}
            </div>
            <div className={sp.spotlightActions}>
              <button
                type="button"
                className={sp.spotlightBtn}
                aria-label="Ещё"
                onClick={(e) => {
                  e.stopPropagation()
                  showMenu(e, playlistMenuItems(pl, undefined))
                }}
              >
                <IconMore size={16} />
              </button>
              <button
                type="button"
                className={`${sp.spotlightBtn} ${sp.spotlightPlayBtn}`}
                aria-label={`Играть «${pl.title}»`}
                onClick={async (e) => {
                  e.stopPropagation()
                  if (busy) return
                  setBusy(true)
                  try {
                    await playPlaylist(pl)
                  } finally {
                    setBusy(false)
                  }
                }}
              >
                {busy ? <PlaybackLoader size={15} /> : <IconPlay size={16} />}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

function SpBrowseTile({ card }: { card: SpotifyBrowseCard }) {
  const push = useRouter((r) => r.push)
  return (
    <button
      type="button"
      className={sp.browseCard}
      style={card.color ? ({ ['--tile-color' as string]: card.color } as React.CSSProperties) : undefined}
      onClick={() => {
        if (card.id && (card.kind === 'playlist' || card.kind === 'album')) {
          push({ name: 'spotify-playlist', id: card.id, kind: card.kind, title: card.title })
        } else if (card.id && card.kind === 'artist') {
          push({ name: 'spotify-artist', id: card.id, title: card.title })
        } else {
          push({ name: 'spotify-search', q: `genre:${card.title}`, ...(card.uri ? { uri: card.uri } : {}) })
        }
      }}
    >
      <span className={sp.browseLabel}>{card.title}</span>
      {card.image && <ServiceImage className={sp.browseImg} src={card.image} alt="" loading="lazy" referrerPolicy="no-referrer" />}
    </button>
  )
}

function SpGate({ children }: { children: ReactNode }) {
  const { phase, regionBlocked, logoutFailed, loggingOut, error, refresh, logout } = useSpotifySession()

  useEffect(() => {
    const off = watchSpotifyPage()
    if (phase === 'checking') void refresh(true)
    return off
  }, [phase, refresh])

  if (logoutFailed || loggingOut) {
    return (
      <ServiceSignIn service="spotify">
        <Button variant="gray" size="lg" disabled={loggingOut} onClick={() => void logout()}>
          {loggingOut ? <><Spinner size={15} /> Выходим…</> : 'Повторить выход'}
        </Button>
        {error && <p role="alert">{error}</p>}
      </ServiceSignIn>
    )
  }
  if (phase !== 'signed-in' || regionBlocked) return <SpotifySignIn />
  return <>{children}</>
}

function playSpotifyTracks(tracks: Track[], index = 0, shuffle = false, label?: string, contextUri?: string) {
  const playable = tracks.filter((t) => t.playable)
  if (!playable.length) {
    toast('В этом списке пока нет доступных треков', 'info')
    return
  }
  const targetKey = tracks[index]?.key
  const mappedIndex = targetKey ? Math.max(0, playable.findIndex((t) => t.key === targetKey)) : 0
  usePlayer.getState().playList(playable, mappedIndex, {
    shuffle,
    source: { kind: 'list', service: 'spotify', label, ...(contextUri ? { contextUri } : {}) },
  })
}

function SpotifyRecent({ tracks }: { tracks: Track[] }) {
  const [expanded, setExpanded] = useState(false)
  const current = usePlayer((x) => x.current?.key)
  const title = 'Недавнее · Spotify'
  return (
    <Section
      title="Недавно слушали"
      onOpen={() => useRouter.getState().push({ name: 'spotify', page: 'recent' })}
      action={{ label: expanded ? 'Плитки' : 'Списком', onClick: () => setExpanded(!expanded) }}
    >
      {expanded ? (
        <TrackList tracks={tracks.slice(0, 6)} />
      ) : (
        <div className={sp.recentGrid}>
          {tracks.slice(0, 6).map((track, index) => (
            <div
              key={`${track.key}-${index}`}
              className={sp.recentItem}
              data-current={track.key === current || undefined}
              onContextMenu={(e) => openTrackMenu(e, track, { list: tracks, index })}
            >
              <button
                type="button"
                className={sp.recentPlay}
                data-tip={`${track.artist} · ${track.title}`}
                aria-label={`Играть «${track.title}» · ${track.artist}`}
                disabled={!track.playable}
                onClick={() => playSpotifyTracks(tracks, index, false, title)}
              >
                <span className={sp.recentArt}>
                  <Artwork size={56} radius={9} seed={track.key} src={track.cover?.s ?? track.cover?.m} />
                  <span aria-hidden="true"><IconPlay size={18} /></span>
                </span>
                <span className={sp.recentMeta}>
                  <span className="truncate">{track.title}</span>
                  <span className="truncate">{track.artist}</span>
                </span>
              </button>
              <IconButton label={`Ещё · ${track.title}`} size={30} onClick={(e) => openTrackMenu(e, track, { list: tracks, index })}>
                <IconMore size={17} />
              </IconButton>
            </div>
          ))}
        </div>
      )}
    </Section>
  )
}

function SpotifyHomeBody() {
  const qc = useQueryClient()
  const sessionUserName = useSpotifySession((s) => s.user?.name)
  const browserUserName = useSpotifyBrowserAccount((s) => s.status?.user?.name)
  const history = usePlayer((s) => s.history)
  const q = useQuery({ queryKey: spKeys.home(), queryFn: () => spotify.getHome() })
  const data = q.data

  const [mixRoll, setMixRoll] = useState(getSpotifyMixRoll)
  const homeTracks = useMemo(() => (data?.sections ?? []).flatMap((sec) => sec.tracks), [data])
  const homePlaylists = useMemo(
    () => [...(data?.sections ?? []).flatMap((sec) => sec.playlists), ...(data?.playlists ?? [])],
    [data],
  )
  const recentRef = useRef<Track[]>([])
  recentRef.current = data?.recentTracks ?? []
  const homeTracksRef = useRef<Track[]>([])
  homeTracksRef.current = homeTracks
  const homePlaylistsRef = useRef<Playlist[]>([])
  homePlaylistsRef.current = homePlaylists
  const refreshTokenRef = useRef(0)
  useEffect(() => () => { refreshTokenRef.current += 1 }, [])

  const mixQ = useQuery({
    queryKey: spKeys.mix(mixRoll),
    enabled: !q.isLoading && !q.isError && Boolean(data),
    staleTime: 10 * 60_000,
    retry: false,
    queryFn: () =>
      buildSpotifyDiscoveryMix({
        roll: mixRoll,
        recentTracks: recentRef.current,
        homeFallback: homeTracksRef.current,
        homeFallbackPlaylists: homePlaylistsRef.current,
      }),
  })
  const mixWave = mixQ.data
  const mixCovers = useMemo(() => {
    const covers = pickRealTrackCovers(
      [
        ...(mixWave?.tracks ?? []),
        ...(data?.recentTracks ?? []),
        ...homeTracks,
        ...history.filter((t) => t.service === 'spotify'),
      ],
      3,
    )
    if (covers.length < 3) {
      for (const pl of homePlaylists) {
        if (covers.length >= 3) break
        if (pl.cover && !covers.includes(pl.cover)) covers.push(pl.cover)
      }
    }
    return covers
  }, [mixWave?.tracks, data?.recentTracks, homeTracks, homePlaylists, history])

  const playDiscoveryMix = async () => {
    if (mixWave?.tracks.length) {
      await usePlayer.getState().playSpotifyMix({
        tracks: mixWave.tracks,
        seedPool: mixWave.seedPool,
        usedSeedUris: mixWave.usedSeedUris,
        label: 'Бесконечный микс',
      })
      return
    }
    const targetRoll = mixRoll
    const forceFresh = Boolean(mixWave && mixWave.tracks.length === 0)
    await usePlayer.getState().playSpotifyMix(async () => {
      const built = await qc.fetchQuery({
        queryKey: spKeys.mix(targetRoll),
        staleTime: forceFresh ? 0 : 10 * 60_000,
        queryFn: () =>
          buildSpotifyDiscoveryMix({
            roll: targetRoll,
            recentTracks: recentRef.current,
            homeFallback: homeTracksRef.current,
            homeFallbackPlaylists: homePlaylistsRef.current,
          }),
      })
      return {
        tracks: built.tracks,
        seedPool: built.seedPool,
        usedSeedUris: built.usedSeedUris,
        label: 'Бесконечный микс',
      }
    })
  }

  const refreshDiscoveryMix = () => {
    const nextRoll = nextSpotifyMixRoll()
    setMixRoll(nextRoll)
    const src = usePlayer.getState().source
    const playingDiscovery = src?.kind === 'mix' && src.service === 'spotify' && src.mixMode === 'discovery'
    if (!playingDiscovery) return
    const tok = ++refreshTokenRef.current
    void qc
      .fetchQuery({
        queryKey: spKeys.mix(nextRoll),
        staleTime: 10 * 60_000,
        queryFn: () =>
          buildSpotifyDiscoveryMix({
            roll: nextRoll,
            recentTracks: recentRef.current,
            homeFallback: homeTracksRef.current,
            homeFallbackPlaylists: homePlaylistsRef.current,
          }),
      })
      .then((fresh) => {
        if (refreshTokenRef.current !== tok) return
        const curSrc = usePlayer.getState().source
        if (curSrc?.kind !== 'mix' || curSrc.service !== 'spotify' || curSrc.mixMode !== 'discovery') return
        if (fresh.tracks.length) {
          void usePlayer.getState().playSpotifyMix({
            tracks: fresh.tracks,
            seedPool: fresh.seedPool,
            usedSeedUris: fresh.usedSeedUris,
            label: 'Бесконечный микс',
          })
        } else {
          toast('Не удалось подобрать другую волну. Попробуйте ещё раз.', 'info')
        }
      })
      .catch((e) => {
        if (refreshTokenRef.current === tok) toast(spotifyError(e), 'error')
      })
  }

  const feedUserName = useMemo(
    () => data?.sections?.find((s) => /^только для (?:тебя|вас)$/i.test(s.subtitle ?? ''))?.title?.trim(),
    [data],
  )
  const displayName = (sessionUserName || browserUserName || feedUserName || '').trim()
  const shownTitles = useMemo(() => new Set((data?.sections ?? []).map((s) => s.title.toLowerCase())), [data])
  const showRecent = !!data?.recentTracks.length && !shownTitles.has('недавно слушали') && !shownTitles.has('недавно прослушано')
  const { primarySections, secondarySections } = useMemo(() => {
    const all = (data?.sections ?? []).slice(0, 10)
    const primary = all.filter((s) => s.personalized !== false)
    const secondary = all.filter((s) => s.personalized === false)
    return { primarySections: primary, secondarySections: secondary }
  }, [data])

  const renderHomeSection = (sec: spotify.SpotifyHomeSection) => {
    const isForYouShelf = /^только для (?:тебя|вас)$/i.test(sec.subtitle ?? '')
    const cleanedSubtitle = isForYouShelf ? undefined : sec.subtitle
    const isRedundantUserHeading =
      isForYouShelf && Boolean(displayName) && sec.title.trim().toLowerCase() === displayName.toLowerCase()

    if (sec.playlists.length > 0) {
      if (isRedundantUserHeading) {
        return (
          <div key={sec.id} style={{ margin: '8px 0 34px' }}>
            <Carousel>
              {sec.playlists.slice(0, 12).map((pl) => (
                <PlaylistCard key={pl.spotifyId ?? pl.id} playlist={pl} />
              ))}
            </Carousel>
          </div>
        )
      }
      return (
        <Section key={sec.id} title={sec.title} subtitle={cleanedSubtitle}>
          <Carousel>
            {sec.playlists.slice(0, 12).map((pl) => (
              <PlaylistCard key={pl.spotifyId ?? pl.id} playlist={pl} />
            ))}
          </Carousel>
        </Section>
      )
    }
    if (sec.artists.length > 0) {
      return (
        <Section key={sec.id} title={sec.title} subtitle={cleanedSubtitle}>
          <Carousel>
            {sec.artists.slice(0, 12).map((ar) => (
              <SpArtistTile key={ar.id} artist={ar} />
            ))}
          </Carousel>
        </Section>
      )
    }
    if (sec.tracks.length > 0) {
      return (
        <Section
          key={sec.id}
          title={sec.title}
          subtitle={cleanedSubtitle}
          action={
            sec.tracks.length > 3
              ? { label: 'Слушать', onClick: () => playSpotifyTracks(sec.tracks, 0, false, sec.title) }
              : undefined
          }
        >
          <TrackList tracks={sec.tracks.slice(0, 8)} />
        </Section>
      )
    }
    return null
  }

  return (
    <>
      {q.isLoading && (
        <>
          <CardsSkeleton />
          <TrackListSkeleton rows={6} />
        </>
      )}

      {q.isError && <SpotifyErrorView title="Рекомендации не загрузились" error={q.error} onRetry={() => void q.refetch()} />}

      {!q.isLoading && !q.isError && data && (
        <>
          <MixHero
            title="Бесконечный микс"
            covers={mixCovers}
            spotifyMix={{ onPlay: playDiscoveryMix }}
            onRefresh={refreshDiscoveryMix}
            refreshing={mixQ.isFetching}
            refreshLabel="Подобрать другую волну"
          />
          {showRecent && <SpotifyRecent tracks={data.recentTracks} />}
          {primarySections.map(renderHomeSection)}

          {(data.spotlights?.length ?? 0) > 0 && (
            <Section title="Подборки Spotify">
              <div className={sp.spotlightGrid}>
                {data.spotlights!.slice(0, 16).map((item) => (
                  <SpSpotlightCard key={item.id} item={item} />
                ))}
              </div>
            </Section>
          )}

          {secondarySections.map(renderHomeSection)}

          {data.playlists.length > 0 && !shownTitles.has('ваши плейлисты') && (
            <Section title="Ваши плейлисты">
              <Carousel>
                {data.playlists.slice(0, 12).map((pl) => (
                  <PlaylistCard key={pl.spotifyId ?? pl.id} playlist={pl} />
                ))}
              </Carousel>
            </Section>
          )}

          {!data.sections?.length && !data.spotlights?.length && !data.playlists.length && !data.recentTracks.length && (
            <EmptyState
              icon={<Sparkles size={26} />}
              title="Рекомендации пока пусты"
            />
          )}
        </>
      )}
    </>
  )
}

function SpotifyBrowseBody() {
  const q = useQuery({ queryKey: spKeys.browse(), queryFn: spotify.getBrowseCategories })
  const items = q.data ?? []

  return (
    <>
      <PageHeader navigation title="Обзор" />
      {q.isLoading && <CardsSkeleton count={12} />}
      {q.isError && <SpotifyErrorView title="Категории не загрузились" error={q.error} onRetry={() => void q.refetch()} />}
      {!q.isLoading && !q.isError && items.length === 0 && (
        <EmptyState icon={<Compass size={26} />} title="Категории не найдены" />
      )}
      {items.length > 0 && (
        <div className={sp.browseGrid}>
          {items.map((card, i) => (
            <SpBrowseTile key={`${card.uri || card.title}-${i}`} card={card} />
          ))}
        </div>
      )}
    </>
  )
}

function SpotifyLikesBody() {
  const [filter, setFilter] = useState('')
  const q = useInfiniteQuery({
    queryKey: spKeys.likes(),
    queryFn: ({ pageParam = 0 }) => spotify.getLikes(pageParam, 50),
    initialPageParam: 0,
    getNextPageParam: nextLikesOffset,
  })

  const { hasNextPage, isFetchingNextPage } = q

  const { tracks: allTracks, total, seconds: totalSec, partial } = useMemo(
    () => likedSummary(q.data?.pages ?? []), [q.data],
  )
  const shown = useMemo(() => filterTracks(allTracks, filter), [allTracks, filter])

  return (
    <>
      <PageHeader navigation
        title="Любимые треки"
        subtitle={[
          total ? `${total} ${pluralRu(total, 'трек', 'трека', 'треков')}` : null,
          totalSec > 0 ? (hasNextPage || partial ? 'от ' : '') + formatLongDuration(totalSec) : null,
          isFetchingNextPage ? 'загружаем…' : null,
        ]
          .filter(Boolean)
          .join(' · ')}
        actions={
          allTracks.length > 0 && (
            <>
              <ExpandableSearch label="Поиск по любимым трекам" value={filter} onChange={setFilter}
                status={filter.trim() ? shown.length + ' из ' + allTracks.length + (hasNextPage ? '+' : '') : ''} />
              <ActionButton primary label="Слушать" disabled={!shown.length}
                onClick={() => playSpotifyTracks(shown, 0, false, 'Любимые треки', 'spotify:collection:tracks')}>
                <IconPlay size={16} aria-hidden />
              </ActionButton>
              <ActionButton label="Перемешать" disabled={!shown.length}
                onClick={() => playSpotifyTracks(shown, 0, true, 'Любимые треки', 'spotify:collection:tracks')}>
                <Shuffle size={17} aria-hidden />
              </ActionButton>
            </>
          )
        }
      />

      {q.isLoading && <TrackListSkeleton rows={12} />}
      {q.isError && !allTracks.length && <SpotifyErrorView title="Любимые треки не загрузились" error={q.error} onRetry={() => void q.refetch()} />}

      {!q.isLoading && !q.isError && allTracks.length === 0 && (
        <EmptyState
          icon={<Heart size={26} />}
          title="В любимых пока пусто"
        />
      )}

      {allTracks.length > 0 && (
        <>
          {shown.length === 0 ? (
            <EmptyState
              icon={<Search size={24} />}
              title="Ничего не найдено среди загруженных"
              action={
                hasNextPage ? (
                  <Button variant="gray" disabled={isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
                    {isFetchingNextPage ? <Spinner size={15} /> : <Plus size={15} />} Загрузить ещё ({allTracks.length} / {total})
                  </Button>
                ) : (
                  <Button onClick={() => setFilter('')}>Очистить фильтр</Button>
                )
              }
            />
          ) : (
            <TrackList tracks={shown} queueMeta={{ kind: 'list', service: 'spotify', label: 'Любимые треки', contextUri: 'spotify:collection:tracks' }} />
          )}

          {shown.length > 0 && hasNextPage && (
            <div className={sp.moreRow}>
              <Button variant="gray" disabled={isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
                {isFetchingNextPage ? <Spinner size={15} /> : <Plus size={15} />} Загрузить ещё ({allTracks.length}{total > allTracks.length ? ` / ${total}` : ''})
              </Button>
            </div>
          )}
        </>
      )}
    </>
  )
}

function SpotifyAlbumsBody() {
  const [filter, setFilter] = useState('')
  const q = useInfiniteQuery({
    queryKey: spKeys.albumsPages(),
    initialPageParam: 0,
    queryFn: ({ pageParam }) => spotify.getMyAlbums(pageParam, 50),
    getNextPageParam: (lastPage, allPages) => {
      const loaded = allPages.reduce((n, p) => n + p.items.length, 0)
      if (!lastPage.items.length || lastPage.items.length < 50) return undefined
      if (lastPage.total > 0 && loaded >= lastPage.total) return undefined
      return loaded
    },
  })
  const items = useMemo(() => {
    const seen = new Set<string>()
    const out: Playlist[] = []
    for (const page of q.data?.pages ?? []) {
      for (const pl of page.items) {
        const key = pl.spotifyId ?? String(pl.id)
        if (seen.has(key)) continue
        seen.add(key)
        out.push(pl)
      }
    }
    return out
  }, [q.data?.pages])
  const total = q.data?.pages[0]?.total ?? items.length
  const term = filter.trim().toLowerCase()
  const shown = useMemo(
    () => (term ? items.filter((pl) => `${pl.title} ${pl.ownerName ?? ''}`.toLowerCase().includes(term)) : items),
    [items, term],
  )

  return (
    <>
      <PageHeader
        navigation
        title="Альбомы"
        subtitle={total ? `${total} ${pluralRu(total, 'альбом', 'альбома', 'альбомов')}` : undefined}
        actions={
          items.length > 0 ? (
            <ExpandableSearch label="Найти среди альбомов" value={filter} onChange={setFilter} />
          ) : undefined
        }
      />
      {q.isLoading && <CardsSkeleton count={8} />}
      {q.isError && !items.length && <SpotifyErrorView title="Альбомы не загрузились" error={q.error} onRetry={() => void q.refetch()} />}
      {!q.isLoading && !q.isError && items.length === 0 && (
        <EmptyState icon={<Disc3 size={26} />} title="Сохранённых альбомов пока нет" />
      )}
      {items.length > 0 && shown.length === 0 && (
        <EmptyState title="Совпадений нет" action={<Button onClick={() => setFilter('')}>Очистить фильтр</Button>} />
      )}
      {shown.length > 0 && (
        <div className={sp.grid}>
          {shown.map((pl) => (
            <PlaylistCard key={pl.spotifyId ?? pl.id} playlist={pl} />
          ))}
        </div>
      )}
      {q.hasNextPage && (
        <div className={sp.moreRow}>
          <Button variant="gray" disabled={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
            {q.isFetchingNextPage ? <Spinner size={15} /> : <Plus size={15} />} Загрузить ещё ({items.length}{total > items.length ? ` / ${total}` : ''})
          </Button>
        </div>
      )}
    </>
  )
}

function SpotifyArtistsBody() {
  const q = useQuery({ queryKey: spKeys.artists(), queryFn: () => spotify.getFollowedArtists(0, 50) })
  const items = q.data ?? []

  return (
    <>
      <PageHeader navigation title="Исполнители" />
      {q.isLoading && <CardsSkeleton count={8} />}
      {q.isError && <SpotifyErrorView title="Исполнители не загрузились" error={q.error} onRetry={() => void q.refetch()} />}
      {!q.isLoading && !q.isError && items.length === 0 && (
        <EmptyState icon={<Users size={26} />} title="Подписок пока нет" />
      )}
      {items.length > 0 && (
        <div className={sp.grid}>
          {items.map((a) => (
            <SpArtistTile key={a.id} artist={a} grid />
          ))}
        </div>
      )}
    </>
  )
}

function SpotifyRecentBody() {
  const q = useQuery({ queryKey: spKeys.recent(), queryFn: () => spotify.getRecentTracks(30) })
  const tracks = q.data ?? []

  return (
    <>
      <PageHeader navigation
        title="Недавнее"
        actions={
          tracks.length > 0 && (
            <ActionButton primary label="Слушать"
              onClick={() => playSpotifyTracks(tracks, 0, false, 'Недавнее · Spotify')}>
              <IconPlay size={16} aria-hidden />
            </ActionButton>
          )
        }
      />
      {q.isLoading && <TrackListSkeleton rows={10} />}
      {q.isError && <SpotifyErrorView title="История не загрузилась" error={q.error} onRetry={() => void q.refetch()} />}
      {!q.isLoading && !q.isError && tracks.length === 0 && (
        <EmptyState icon={<Clock3 size={26} />} title="История пока пуста" />
      )}
      {tracks.length > 0 && <TrackList tracks={tracks} />}
    </>
  )
}

function SpotifyPlaylistsBody() {
  const [filter, setFilter] = useState('')
  const q = useQuery({ queryKey: spKeys.myPlaylists(), queryFn: spotify.getMyPlaylists })
  const items = q.data ?? []
  const term = filter.trim().toLowerCase()
  const shown = useMemo(
    () => (term ? items.filter((pl) => `${pl.title} ${pl.ownerName ?? ''}`.toLowerCase().includes(term)) : items),
    [items, term],
  )

  return (
    <>
      <PageHeader
        navigation
        title="Плейлисты"
        subtitle={items.length ? `${items.length} ${pluralRu(items.length, 'плейлист', 'плейлиста', 'плейлистов')}` : undefined}
        actions={
          items.length > 0 ? (
            <ExpandableSearch label="Найти среди плейлистов" value={filter} onChange={setFilter} />
          ) : undefined
        }
      />
      {q.isLoading && <CardsSkeleton count={8} />}
      {q.isError && <SpotifyErrorView title="Плейлисты не загрузились" error={q.error} onRetry={() => void q.refetch()} />}
      {!q.isLoading && !q.isError && items.length === 0 && (
        <EmptyState icon={<ListMusic size={26} />} title="Плейлистов пока нет" />
      )}
      {items.length > 0 && shown.length === 0 && (
        <EmptyState title="Совпадений нет" action={<Button onClick={() => setFilter('')}>Очистить фильтр</Button>} />
      )}
      {shown.length > 0 && (
        <div className={sp.grid}>
          {shown.map((pl) => (
            <PlaylistCard key={pl.spotifyId ?? pl.id} playlist={pl} />
          ))}
        </div>
      )}
    </>
  )
}

export function SpotifyPage() {
  const page = useRouter((r) => (r.route.name === 'spotify' ? (r.route.page ?? 'home') : 'home'))
  return (
    <SpGate>
      {page === 'browse' ? (
        <SpotifyBrowseBody />
      ) : page === 'liked' ? (
        <SpotifyLikesBody />
      ) : page === 'albums' ? (
        <SpotifyAlbumsBody />
      ) : page === 'artists' ? (
        <SpotifyArtistsBody />
      ) : page === 'recent' ? (
        <SpotifyRecentBody />
      ) : page === 'library' ? (
        <SpotifyPlaylistsBody />
      ) : (
        <SpotifyHomeBody />
      )}
    </SpGate>
  )
}

function SpotifyPlaylistPageBody({ id, kind = 'playlist', title: initialTitle }: { id: string; kind?: 'playlist' | 'album'; title?: string }) {
  const qc = useQueryClient()
  const setTitle = useChrome((c) => c.setTitle)
  const q = useQuery({
    queryKey: spKeys.playlist(id, kind),
    queryFn: () => spotify.getPlaylistOrAlbum(id, kind),
  })
  const albumsQ = useQuery({
    queryKey: spKeys.albums(),
    queryFn: () => spotify.getAllMyAlbums(),
    enabled: kind === 'album',
  })
  const myPlaylistsQ = useQuery({
    queryKey: spKeys.myPlaylists(),
    queryFn: spotify.getMyPlaylists,
    enabled: kind === 'playlist',
  })
  const editableQ = useQuery({
    queryKey: spKeys.editablePlaylists(),
    queryFn: spotify.getEditablePlaylists,
    enabled: kind === 'playlist',
  })

  const [loadingMore, setLoadingMore] = useState(false)
  const [rawOffset, setRawOffset] = useState<number | null>(null)
  const [exhausted, setExhausted] = useState(false)
  const [savingLibrary, setSavingLibrary] = useState(false)
  const [radioBusy, setRadioBusy] = useState(false)
  const activeKeyRef = useRef(`${kind}:${id}`)
  activeKeyRef.current = `${kind}:${id}`

  useEffect(() => {
    setLoadingMore(false)
    setRawOffset(null)
    setExhausted(false)
  }, [id, kind])

  const pl: Playlist | undefined = q.data?.playlist
  const tracks = useMemo(() => q.data?.tracks ?? [], [q.data?.tracks])

  useEffect(() => setTitle(pl?.title ?? initialTitle ?? ''), [pl?.title, initialTitle, setTitle])

  const pagedAlbums = kind === 'album'
    ? qc.getQueryData<{ pages?: { items: Playlist[] }[] }>(spKeys.albumsPages())
    : undefined
  const inPagedAlbums = Boolean(pagedAlbums?.pages?.some((pg) => pg.items.some((a) => a.spotifyId === id)))
  const albumsComplete = Boolean(
    albumsQ.isSuccess &&
      albumsQ.data &&
      (albumsQ.data.total <= 0 || albumsQ.data.items.length >= albumsQ.data.total),
  )
  const inAllAlbums = (albumsQ.data?.items ?? []).some((a) => a.spotifyId === id)
  const isSavedAlbum =
    kind === 'album' &&
    (albumsComplete
      ? inAllAlbums
      : inAllAlbums || Boolean(pl?.isFollowed) || inPagedAlbums)
  const isEditable = kind === 'playlist' && (editableQ.data ?? []).some((p) => p.spotifyId === id)
  const isSavedPlaylist = kind === 'playlist' && (myPlaylistsQ.data ?? []).some((p) => p.spotifyId === id)
  const isSaved = kind === 'album' ? isSavedAlbum : isSavedPlaylist
  const totalCount = Math.max(tracks.length, pl?.count ?? 0)
  const totalSec = tracks.reduce((n, t) => n + t.duration, 0)

  const toggleSaveToLibrary = async () => {
    if (savingLibrary) return
    setSavingLibrary(true)
    try {
      const next = !isSaved
      if (kind === 'album') {
        await spotify.setAlbumSaved(id, next)
        await Promise.all([
          qc.invalidateQueries({ queryKey: spKeys.albums() }),
          qc.invalidateQueries({ queryKey: spKeys.albumsPages() }),
          qc.invalidateQueries({ queryKey: spKeys.playlist(id, 'album') }),
        ])
        toast(next ? 'Альбом добавлен в медиатеку' : 'Альбом убран из медиатеки', next ? 'added' : 'removed')
      } else {
        await spotify.setPlaylistSaved(id, next)
        await Promise.all([
          qc.invalidateQueries({ queryKey: spKeys.myPlaylists() }),
          qc.invalidateQueries({ queryKey: spKeys.playlist(id, 'playlist') }),
        ])
        toast(next ? 'Плейлист сохранён в медиатеку' : 'Плейлист убран из медиатеки', next ? 'added' : 'removed')
      }
    } catch (e) {
      toast(spotifyError(e), 'error')
    } finally {
      setSavingLibrary(false)
    }
  }

  const startRadio = async () => {
    if (radioBusy) return
    const seed = tracks[0]?.spotifyId ? `spotify:track:${tracks[0].spotifyId}` : kind === 'album' ? `spotify:album:${id}` : ''
    if (!seed) return
    setRadioBusy(true)
    try {
      const radio = await spotify.getTrackRadio(seed)
      const list = radio.length ? radio : tracks
      if (!list.length) {
        toast('Не удалось подобрать радио', 'error')
        return
      }
      usePlayer.getState().playList(list, 0, {
        shuffle: false,
        source: { kind: 'mix', service: 'spotify', label: `Радио · ${pl?.title ?? initialTitle ?? 'Spotify'}`, seed, usedSeeds: [seed] },
      })
    } catch (e) {
      toast(spotifyError(e), 'error')
    } finally {
      setRadioBusy(false)
    }
  }

  const loadMoreTracks = async () => {
    if (loadingMore || exhausted) return
    const targetKey = `${kind}:${id}`
    const offset = rawOffset ?? tracks.length
    const cover = pl?.cover ? { s: pl.cover, m: pl.cover, l: pl.cover } : undefined
    const album: Track['album'] = kind === 'album' && pl ? { id: pl.id, ownerId: 0, title: pl.title, spotifyId: id } : undefined
    setLoadingMore(true)
    try {
      const page = await spotify.getPlaylistTracksPage(id, kind, offset, 100, { cover, album })
      if (activeKeyRef.current !== targetKey) return
      const nextOffset = offset + page.rawCount
      setRawOffset(nextOffset)
      if (page.rawCount === 0 || (page.total > 0 && nextOffset >= page.total)) {
        setExhausted(true)
      }
      if (page.tracks.length) {
        qc.setQueryData<{ playlist: Playlist; tracks: Track[] }>(spKeys.playlist(id, kind), (old) => {
          if (!old) return old
          const seen = new Set(old.tracks.map((t) => `${t.key}:${t.spotifyUid ?? ''}`))
          const fresh = page.tracks.filter((t) => !seen.has(`${t.key}:${t.spotifyUid ?? ''}`))
          return { ...old, tracks: [...old.tracks, ...fresh] }
        })
      }
    } catch (e) {
      if (activeKeyRef.current === targetKey) toast(spotifyError(e), 'error')
    } finally {
      if (activeKeyRef.current === targetKey) setLoadingMore(false)
    }
  }

  const menuExtra = isEditable
    ? (t: Track) =>
        t.spotifyUid
          ? [
              {
                label: 'Убрать из плейлиста',
                icon: <Trash2 size={15} />,
                danger: true,
                onSelect: async () => {
                  const uid = t.spotifyUid!
                  try {
                    await spotify.removeTrackFromPlaylist(id, uid)
                    qc.setQueryData<{ playlist: Playlist; tracks: Track[] }>(spKeys.playlist(id, kind), (old) => {
                      if (!old) return old
                      const nextTracks = old.tracks.filter((x) => x.spotifyUid !== uid)
                      return {
                        playlist: { ...old.playlist, count: Math.max(nextTracks.length, old.playlist.count - 1) },
                        tracks: nextTracks,
                      }
                    })
                    void qc.invalidateQueries({ queryKey: spKeys.myPlaylists() })
                    toast('Трек убран из плейлиста', 'removed')
                  } catch (e) {
                    toast(spotifyError(e), 'error')
                  }
                },
              },
            ]
          : []
    : undefined

  return (
    <>
      {q.isError && <SpotifyErrorView title="Плейлист недоступен" error={q.error} onRetry={() => void q.refetch()} />}

      {!q.isError && (
        <>
          <div className={p.hero}>
            <Artwork
              className={p.heroArt}
              src={pl?.cover}
              mosaic={pl?.covers}
              size={220}
              radius={14}
              seed={pl?.title ?? id}
            />
            <div style={{ minWidth: 0 }}>
              <h1 className={p.heroTitle}>{pl?.title ?? initialTitle ?? '…'}</h1>
              {pl?.ownerName && <div className={p.heroOwner}>{pl.ownerName}</div>}
              <div className={p.heroMeta}>
                {[
                  kind === 'album' ? 'Альбом' : 'Плейлист',
                  totalCount ? `${totalCount} ${pluralRu(totalCount, 'трек', 'трека', 'треков')}` : null,
                  totalSec ? formatLongDuration(totalSec) : null,
                  pl?.year ? String(pl.year) : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
              {pl?.description && <p className={p.heroDesc}>{pl.description}</p>}
              <div className={p.heroActions}>
                <ActionButton primary label="Слушать" disabled={!tracks.length}
                  onClick={() => playSpotifyTracks(tracks, 0, false, pl?.title, `spotify:${kind}:${id}`)}>
                  <IconPlay size={16} aria-hidden />
                </ActionButton>
                <ActionButton label="Перемешать" disabled={!tracks.length}
                  onClick={() => playSpotifyTracks(tracks, 0, true, pl?.title, `spotify:${kind}:${id}`)}>
                  <Shuffle size={17} aria-hidden />
                </ActionButton>
                {(tracks[0]?.spotifyId || kind === 'album') && (
                  <ActionButton label="Радио" disabled={radioBusy} onClick={() => void startRadio()}>
                    {radioBusy ? <Spinner size={16} /> : <Radio size={17} aria-hidden />}
                  </ActionButton>
                )}
                {(kind === 'album' || !isEditable) && (
                  <ActionButton label={isSaved ? 'Убрать из медиатеки' : 'Сохранить в медиатеку'} aria-pressed={isSaved}
                    disabled={savingLibrary} onClick={() => void toggleSaveToLibrary()}>
                    <Heart size={17} aria-hidden fill={isSaved ? 'currentColor' : 'none'} />
                  </ActionButton>
                )}
                {pl && (
                  <ActionButton label="Ещё" onClick={(e) => showMenu(e, playlistMenuItems({ ...pl, isFollowed: isSaved }, tracks))}>
                    <IconMore size={20} />
                  </ActionButton>
                )}
              </div>
            </div>
          </div>

          {q.isLoading && <TrackListSkeleton rows={10} />}
          {!q.isLoading && tracks.length === 0 && (
            <EmptyState icon={<ListMusic size={26} />} title="Треков пока нет" />
          )}
          {tracks.length > 0 && <TrackList tracks={tracks} playlist={pl} queueMeta={{ kind: 'list', service: 'spotify', label: pl?.title, contextUri: `spotify:${kind}:${id}` }} menuExtra={menuExtra} />}

          {!q.isLoading && !exhausted && totalCount > tracks.length && (
            <div className={sp.moreRow}>
              <Button variant="gray" disabled={loadingMore} onClick={() => void loadMoreTracks()}>
                {loadingMore ? <Spinner size={15} /> : <Plus size={15} />} Загрузить ещё треки ({tracks.length} / {totalCount})
              </Button>
            </div>
          )}
        </>
      )}
    </>
  )
}

export function SpotifyPlaylistPage(props: { id: string; kind?: 'playlist' | 'album'; title?: string }) {
  return (
    <SpGate>
      <SpotifyPlaylistPageBody {...props} />
    </SpGate>
  )
}

function SpotifyArtistPageBody({ id, title: initialTitle }: { id: string; title?: string }) {
  const qc = useQueryClient()
  const setTitle = useChrome((c) => c.setTitle)
  const q = useQuery({ queryKey: spKeys.artist(id), queryFn: () => spotify.getArtist(id) })
  const relQ = useQuery({ queryKey: spKeys.artistRelated(id), queryFn: () => spotify.getArtistRelated(id) })
  const followingQ = useQuery({ queryKey: spKeys.artists(), queryFn: () => spotify.getFollowedArtists(0, 50) })

  const [followBusy, setFollowBusy] = useState(false)
  const [radioBusy, setRadioBusy] = useState(false)

  const artist = q.data?.artist
  const tracks = q.data?.tracks ?? []
  const releases = q.data?.albums ?? []
  const related = relQ.data ?? []
  const isFollowed = artist?.saved ?? (followingQ.data ?? []).some((a) => a.id === id)
  const albumsOnly = useMemo(() => releases.filter((a) => a.albumType !== 'single'), [releases])
  const singlesOnly = useMemo(() => releases.filter((a) => a.albumType === 'single'), [releases])

  useEffect(() => setTitle(artist?.name ?? initialTitle ?? ''), [artist?.name, initialTitle, setTitle])

  const artistSubtitle = artist?.monthlyListeners
    ? `${formatPlaysShort(artist.monthlyListeners)} слушателей в месяц · Spotify`
    : artist?.followers
      ? `${formatPlaysShort(artist.followers)} подписчиков · Spotify`
      : 'Исполнитель · Spotify'

  const toggleFollow = async () => {
    if (followBusy) return
    setFollowBusy(true)
    try {
      await spotify.setArtistFollowed(id, !isFollowed)
      await Promise.all([
        qc.invalidateQueries({ queryKey: spKeys.artists() }),
        qc.invalidateQueries({ queryKey: spKeys.artist(id) }),
      ])
      toast(!isFollowed ? `Вы подписались на ${artist?.name ?? 'исполнителя'}` : 'Подписка отменена', !isFollowed ? 'added' : 'removed')
    } catch (e) {
      toast(spotifyError(e), 'error')
    } finally {
      setFollowBusy(false)
    }
  }

  const startArtistRadio = async () => {
    if (radioBusy) return
    setRadioBusy(true)
    try {
      const radio = await spotify.getTrackRadio(`spotify:artist:${id}`)
      const list = radio.length ? radio : tracks
      if (!list.length) {
        toast('Не удалось собрать радио исполнителя', 'error')
        return
      }
      usePlayer.getState().playList(list, 0, {
        shuffle: false,
        source: { kind: 'mix', service: 'spotify', label: `Радио · ${artist?.name ?? initialTitle ?? 'Исполнитель'}`, seed: `spotify:artist:${id}`, usedSeeds: [`spotify:artist:${id}`] },
      })
    } catch (e) {
      toast(spotifyError(e), 'error')
    } finally {
      setRadioBusy(false)
    }
  }

  return (
    <>
      {q.isError && <SpotifyErrorView title="Профиль исполнителя не загрузился" error={q.error} onRetry={() => void q.refetch()} />}

      {!q.isError && (
        <>
          <div className={sp.artistHero}>
            <Artwork className={sp.artistAvatar} src={artist?.avatar} size={180} radius={999} seed={artist?.name ?? id} />
            <div style={{ minWidth: 0 }}>
              <h1 className={p.heroTitle}>{artist?.name ?? initialTitle ?? '…'}</h1>
              <div className={p.heroMeta}>{artistSubtitle}</div>
              <div className={p.heroActions}>
                <ActionButton primary label="Слушать" disabled={!tracks.length}
                  onClick={() => playSpotifyTracks(tracks, 0, false, artist?.name, `spotify:artist:${id}`)}>
                  <IconPlay size={16} aria-hidden />
                </ActionButton>
                <ActionButton label="Перемешать" disabled={!tracks.length}
                  onClick={() => playSpotifyTracks(tracks, 0, true, artist?.name, `spotify:artist:${id}`)}>
                  <Shuffle size={17} aria-hidden />
                </ActionButton>
                <ActionButton label="Радио" disabled={radioBusy} onClick={() => void startArtistRadio()}>
                  {radioBusy ? <Spinner size={16} /> : <Radio size={17} aria-hidden />}
                </ActionButton>
                <ActionButton label={isFollowed ? 'Отписаться' : 'Подписаться'} aria-pressed={isFollowed}
                  disabled={followBusy} onClick={() => void toggleFollow()}>
                  {isFollowed ? <Check size={17} aria-hidden /> : <Plus size={17} aria-hidden />}
                </ActionButton>
                <ActionButton
                  label="Ещё"
                  onClick={(e) =>
                    showMenu(e, [
                      {
                        label: 'Скопировать ссылку',
                        icon: <Copy size={15} />,
                        onSelect: () => {
                          void navigator.clipboard
                            .writeText(`https://open.spotify.com/artist/${id}`)
                            .then(() => toast('Ссылка скопирована', 'info'))
                            .catch(() => toast('Не удалось скопировать ссылку', 'error'))
                        },
                      },
                    ])
                  }
                >
                  <IconMore size={20} />
                </ActionButton>
              </div>
            </div>
          </div>

          {q.isLoading && <TrackListSkeleton rows={8} />}

          {!q.isLoading && tracks.length > 0 && (
            <Section title="Популярные треки">
              <TrackList tracks={tracks} queueMeta={{ kind: 'list', service: 'spotify', label: artist?.name, contextUri: `spotify:artist:${id}` }} />
            </Section>
          )}

          {!q.isLoading && albumsOnly.length > 0 && singlesOnly.length > 0 ? (
            <>
              <Section title="Альбомы">
                <Carousel>
                  {albumsOnly.map((al) => (
                    <PlaylistCard key={al.spotifyId ?? al.id} playlist={al} />
                  ))}
                </Carousel>
              </Section>
              <Section title="Синглы и EP">
                <Carousel>
                  {singlesOnly.map((al) => (
                    <PlaylistCard key={al.spotifyId ?? al.id} playlist={al} />
                  ))}
                </Carousel>
              </Section>
            </>
          ) : (
            !q.isLoading &&
            releases.length > 0 && (
              <Section title="Релизы и альбомы">
                <Carousel>
                  {releases.map((al) => (
                    <PlaylistCard key={al.spotifyId ?? al.id} playlist={al} />
                  ))}
                </Carousel>
              </Section>
            )
          )}

          {related.length > 0 && (
            <Section title="Похожие исполнители">
              <Carousel>
                {related.map((rel) => (
                  <SpArtistTile key={rel.id} artist={rel} />
                ))}
              </Carousel>
            </Section>
          )}

          {!q.isLoading && !tracks.length && !releases.length && (
            <EmptyState icon={<Mic2 size={26} />} title="Треки не найдены" />
          )}
        </>
      )}
    </>
  )
}

export function SpotifyArtistPage(props: { id: string; title?: string }) {
  return (
    <SpGate>
      <SpotifyArtistPageBody {...props} />
    </SpGate>
  )
}

function SpotifyCategoryView({ title, uri = '' }: { title: string; uri?: string }) {
  const push = useRouter((r) => r.push)
  const q = useQuery({
    queryKey: spKeys.category(title, '', uri),
    queryFn: () => spotify.getBrowseCategory(title, '', uri),
    enabled: title.length > 0 || uri.length > 0,
  })
  const data = q.data
  const displayTitle = data?.title || title
  const sections = data?.sections ?? []
  const subcategories = data?.subcategories ?? []
  const playlists = data?.playlists ?? []
  const tracks = data?.tracks ?? []
  const albums = data?.albums ?? []

  return (
    <>
      <PageHeader
        title={displayTitle}
        actions={
          <>
            {tracks.length > 0 && (
              <>
                <ActionButton primary label="Слушать жанр"
                  onClick={() => playSpotifyTracks(tracks, 0, false, displayTitle)}>
                  <IconPlay size={16} aria-hidden />
                </ActionButton>
                <ActionButton label="Перемешать"
                  onClick={() => playSpotifyTracks(tracks, 0, true, displayTitle)}>
                  <Shuffle size={17} aria-hidden />
                </ActionButton>
              </>
            )}
            <ActionButton label="Все категории" onClick={() => push({ name: 'spotify', page: 'browse' })}>
              <LayoutGrid size={17} aria-hidden />
            </ActionButton>
          </>
        }
      />

      {q.isLoading && (
        <>
          <CardsSkeleton count={8} />
          <TrackListSkeleton rows={8} />
        </>
      )}

      {q.isError && <SpotifyErrorView title="Подборки жанра не загрузились" error={q.error} onRetry={() => void q.refetch()} />}

      {!q.isLoading && !q.isError && (
        <>
          {subcategories.length > 0 && (
            <Section title="Подкатегории">
              <div className={sp.browseGrid}>
                {subcategories.map((card, i) => (
                  <SpBrowseTile key={`${card.uri || card.title}-${i}`} card={card} />
                ))}
              </div>
            </Section>
          )}

          {sections.length > 0 ? (
            sections.map((sec) => {
              if (sec.playlists.length > 0) {
                return (
                  <Section key={sec.id} title={sec.title}>
                    <Carousel>
                      {sec.playlists.slice(0, 14).map((pl) => (
                        <PlaylistCard key={pl.spotifyId ?? pl.id} playlist={pl} />
                      ))}
                    </Carousel>
                  </Section>
                )
              }
              if (sec.artists.length > 0) {
                return (
                  <Section key={sec.id} title={sec.title}>
                    <Carousel>
                      {sec.artists.slice(0, 12).map((ar) => (
                        <SpArtistTile key={ar.id} artist={ar} />
                      ))}
                    </Carousel>
                  </Section>
                )
              }
              if (sec.tracks.length > 0) {
                return (
                  <Section
                    key={sec.id}
                    title={sec.title}
                    action={{ label: 'Слушать', onClick: () => playSpotifyTracks(sec.tracks, 0, false, sec.title) }}
                  >
                    <TrackList tracks={sec.tracks.slice(0, 15)} />
                  </Section>
                )
              }
              return null
            })
          ) : (
            <>
              {playlists.length > 0 && (
                <Section title="Плейлисты и подборки жанра">
                  <div className={sp.grid}>
                    {playlists.slice(0, 18).map((pl) => (
                      <PlaylistCard key={pl.spotifyId ?? pl.id} playlist={pl} />
                    ))}
                  </div>
                </Section>
              )}

              {tracks.length > 0 && (
                <Section
                  title="Популярные треки жанра"
                  action={{ label: 'Слушать всё', onClick: () => playSpotifyTracks(tracks, 0, false, displayTitle) }}
                >
                  <TrackList tracks={tracks.slice(0, 20)} />
                </Section>
              )}

              {albums.length > 0 && (
                <Section title="Альбомы жанра">
                  <Carousel>
                    {albums.slice(0, 12).map((al) => (
                      <PlaylistCard key={al.spotifyId ?? al.id} playlist={al} />
                    ))}
                  </Carousel>
                </Section>
              )}
            </>
          )}

          {!sections.length && !playlists.length && !tracks.length && !albums.length && !subcategories.length && (
            <EmptyState icon={<Compass size={26} />} title="Подборки не найдены" text={`Не удалось загрузить плейлисты для жанра «${displayTitle}».`} />
          )}
        </>
      )}
    </>
  )
}

function SpotifySearchPageBody({ q: query, uri }: { q: string; uri?: string }) {
  const trimmed = query.trim()
  const isGenre = /^genre:\s*\S/i.test(trimmed)
  const genreTitle = isGenre ? trimmed.replace(/^genre:/i, '').trim() : ''
  const debounced = useDebounced(trimmed, 300)
  const searchTerm = isGenre ? '' : debounced

  const q = useQuery({
    queryKey: spKeys.search(searchTerm),
    queryFn: () => spotify.search(searchTerm),
    enabled: searchTerm.length > 1 && !isGenre,
  })
  const ownLikesQ = useQuery({
    queryKey: ['sp-search-likes'],
    queryFn: () => spotify.getLikes(0, 100),
    staleTime: 60_000,
    enabled: searchTerm.length >= 2 && !isGenre,
  })
  const browseQ = useQuery({
    queryKey: spKeys.browse(),
    queryFn: spotify.getBrowseCategories,
    enabled: trimmed.length === 0,
  })

  const res = q.data
  const browseItems = browseQ.data ?? []
  const ownMatches = useMemo(() => {
    if (!searchTerm || searchTerm.length < 2) return []
    return filterTracks(ownLikesQ.data?.items ?? [], searchTerm).slice(0, 8)
  }, [ownLikesQ.data?.items, searchTerm])

  const scope = useResultScope(searchTerm, [
    ['own', 'Медиатека', ownMatches.length],
    ['tracks', 'Треки', res?.tracks.length ?? 0],
    ['artists', 'Артисты', res?.artists.length ?? 0],
    ['albums', 'Альбомы', res?.albums?.length ?? 0],
    ['lists', 'Плейлисты', res?.playlists.length ?? 0],
  ])

  if (isGenre && genreTitle) {
    return <SpotifyCategoryView title={genreTitle} uri={uri} />
  }

  return (
    <>
      <SearchHeader service="Spotify" term={trimmed} />
      {trimmed.length === 1 && <SearchPrompt short />}
      {trimmed.length > 1 && trimmed !== searchTerm && <TrackListSkeleton rows={4} />}

      {!trimmed && (
        <>
          {browseQ.isLoading && <CardsSkeleton count={8} />}
          {browseQ.isError && <SpotifyErrorView title="Категории не загрузились" error={browseQ.error} onRetry={() => void browseQ.refetch()} />}
          {browseQ.data?.length === 0 && <SearchPrompt />}
          {browseItems.length > 0 && (
            <Section title="Обзор категорий">
              <div className={sp.browseGrid}>
                {browseItems.map((card, i) => (
                  <SpBrowseTile key={`${card.uri || card.title}-${i}`} card={card} />
                ))}
              </div>
            </Section>
          )}
        </>
      )}

      {trimmed === searchTerm && searchTerm.length > 1 && q.isLoading && (
        <>
          <CardsSkeleton />
          <TrackListSkeleton rows={8} />
        </>
      )}

      {trimmed === searchTerm && searchTerm.length > 1 && q.isError && <SpotifyErrorView title="Поиск не сработал" error={q.error} onRetry={() => void q.refetch()} />}

      {trimmed === searchTerm && searchTerm.length > 1 && !q.isLoading && !q.isError && res && (
        <>
          {scope.buttons}
          {scope.includes('own') && ownMatches.length > 0 && (
            <Section
              title="В моей медиатеке"
              action={{ label: 'Слушать', onClick: () => playSpotifyTracks(ownMatches, 0, false, searchTerm) }}
            >
              <TrackList tracks={ownMatches} />
            </Section>
          )}
          {scope.includes('artists') && res.artists.length > 0 && (
            <Section title="Исполнители">
              <Carousel>
                {res.artists.slice(0, 12).map((a) => (
                  <SpArtistTile key={a.id} artist={a} />
                ))}
              </Carousel>
            </Section>
          )}
          {scope.includes('albums') && (res.albums?.length ?? 0) > 0 && (
            <Section title="Альбомы">
              <Carousel>
                {(res.albums ?? []).slice(0, 12).map((al) => (
                  <PlaylistCard key={al.spotifyId ?? al.id} playlist={al} />
                ))}
              </Carousel>
            </Section>
          )}
          {scope.includes('lists') && res.playlists.length > 0 && (
            <Section title="Плейлисты">
              <Carousel>
                {res.playlists.slice(0, 12).map((pl) => (
                  <PlaylistCard key={pl.spotifyId ?? pl.id} playlist={pl} />
                ))}
              </Carousel>
            </Section>
          )}
          {scope.includes('tracks') && res.tracks.length > 0 && (
            <Section
              title="Треки"
              action={{ label: 'Слушать', onClick: () => playSpotifyTracks(res.tracks, 0, false, searchTerm) }}
            >
              <TrackList tracks={res.tracks} />
            </Section>
          )}
          {!ownMatches.length && !res.tracks.length && !res.artists.length && !res.playlists.length && !(res.albums?.length ?? 0) && (
            <EmptyState icon={<Search size={26} />} title="Ничего не найдено" />
          )}
        </>
      )}
    </>
  )
}

export function SpotifySearchPage(props: { q: string; uri?: string }) {
  return (
    <SpGate>
      <SpotifySearchPageBody {...props} />
    </SpGate>
  )
}
