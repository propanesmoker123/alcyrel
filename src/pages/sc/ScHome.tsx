import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useChrome } from '../../app/chrome'
import { Button } from '../../components/controls'
import type { Playlist, Track } from '../../vk/models'
import { pickRealTrackCovers } from '../../lib/covers'
import { Carousel, CardsSkeleton, EmptyState, MixHero, PlaylistCard, playlistSubtitle, Section, TrackListSkeleton, usePlaylistCovers } from '../../components/cards'
import { PageHeader } from '../../components/PageHeader'
import { TrackGrid, TrackList } from '../../components/TrackList'
import { usePlayer } from '../../player/store'
import * as sc from '../../sc/api'
import { describeScError } from '../../sc/errors'
import { buildForYouWave, waveSubtitle } from '../../sc/forYou'
import { scKeys } from '../../sc/queries'
import { useScSession } from '../../sc/session'
import { ScGate } from './ScGate'

// Starts with a fresh roll per app launch, and stays stable across in-app tab switches until the user clicks «Обновить».
let sessionRoll = 1 + (Date.now() % 9973)
const recentSeedIds = new Set<number>()
const recentWaveKeys = new Set<string>()

function nextWaveRoll(): number {
  sessionRoll += 1
  return sessionRoll
}

function useScForYouWave(me: number, browser: boolean) {
  const [roll, setRoll] = useState(sessionRoll)
  const history = usePlayer((p) => p.history)
  const scHistory = useMemo(() => history.filter((t) => t.service === 'sc' && t.playable), [history])
  const scHistoryRef = useRef(scHistory)
  scHistoryRef.current = scHistory

  const q = useQuery({
    queryKey: scKeys.forYou(me, roll),
    enabled: me > 0,
    staleTime: 10 * 60_000,
    queryFn: async () => {
      const [likesRes, recentRes] = await Promise.allSettled([
        sc.getLikes(me),
        browser ? sc.getRecentlyPlayed() : Promise.resolve<Track[]>([]),
      ])
      const candidates: Track[] = []
      if (likesRes.status === 'fulfilled') candidates.push(...likesRes.value.items)
      if (recentRes.status === 'fulfilled') candidates.push(...recentRes.value)
      candidates.push(...scHistoryRef.current)
      if (!candidates.length) {
        try {
          const feed = await sc.getStreamFeed()
          for (const item of feed.items) {
            if (item.track) candidates.push(item.track)
          }
        } catch {
          // Optional fallback when user has no likes or local history yet.
        }
      }

      const wave = await buildForYouWave({
        candidates,
        fetchRelated: (id, limit) => sc.getRelatedTracks(id, limit),
        roll,
        avoidSeedIds: recentSeedIds,
        avoidTrackKeys: recentWaveKeys,
        limit: 30,
      })

      if (recentSeedIds.size > 18) recentSeedIds.clear()
      for (const s of wave.seeds) recentSeedIds.add(s.id)
      if (recentWaveKeys.size > 90) recentWaveKeys.clear()
      for (const t of wave.tracks.slice(0, 18)) recentWaveKeys.add(t.key)

      return wave
    },
  })

  const refresh = useCallback(() => {
    setRoll(nextWaveRoll())
  }, [])

  return { q, roll, refresh }
}

export function ScHome() {
  const browser = useScSession((x) => x.browser)
  return (
    <ScGate>
      {browser ? <BrowserHome /> : <HomeBody />}
    </ScGate>
  )
}

function FeaturedSet({ playlist, onRefresh, refreshing }: { playlist: Playlist; onRefresh?: () => void; refreshing?: boolean }) {
  const art = usePlaylistCovers(playlist)
  const covers = [...(art.src ? [art.src] : []), ...(art.mosaic ?? [])]
  return (
    <MixHero
      title="Для вас"
      covers={covers}
      onRefresh={onRefresh}
      refreshing={refreshing}
      feature={{
        id: `set:${playlist.urn ?? playlist.id}`,
        label: playlist.title,
        subtitle: [playlist.title, playlistSubtitle(playlist)].filter(Boolean).join(' · '),
        tracks: async () => (await sc.getPlaylistWithTracks(playlist)).tracks,
        playlist,
      }}
    />
  )
}

function BrowserHome() {
  const me = useScSession((x) => x.user?.id ?? 0)
  const setTitle = useChrome((c) => c.setTitle)
  const q = useQuery({ queryKey: ['sc-recently-played', me], queryFn: sc.getRecentlyPlayed })
  const { q: waveQ, roll, refresh: refreshWave } = useScForYouWave(me, true)
  const wave = waveQ.data
  const hasWave = Boolean(wave && wave.tracks.length > 0)
  const hasPlayable = Boolean(q.data?.some((t) => t.playable))
  const refreshAll = useCallback(() => {
    refreshWave()
    void q.refetch()
  }, [refreshWave, q])

  useEffect(() => setTitle(hasWave || hasPlayable ? 'Для вас' : 'Недавнее в SoundCloud'), [setTitle, hasWave, hasPlayable])

  return (
    <>
      {hasWave && wave ? (
        <MixHero
          title="Для вас"
          covers={pickRealTrackCovers(wave.tracks, 3)}
          onRefresh={refreshAll}
          refreshing={waveQ.isFetching}
          feature={{
            id: `wave:${me}:${roll}`,
            label: 'Свежая волна SoundCloud',
            subtitle: waveSubtitle(wave.seeds, wave.tracks.length),
            tracks: async () => wave.tracks,
          }}
        />
      ) : hasPlayable && q.data ? (
        <MixHero
          title="Для вас"
          covers={pickRealTrackCovers(q.data, 3)}
          onRefresh={refreshAll}
          refreshing={waveQ.isFetching || q.isFetching}
          feature={{ id: `recent:${me}`, label: 'Недавнее в SoundCloud', tracks: async () => q.data }}
        />
      ) : <PageHeader navigation title="Для вас" />}

      {hasWave && wave && (
        <Section
          title="Подобрано для вас"
          subtitle={waveSubtitle(wave.seeds, wave.tracks.length)}
          action={{ label: waveQ.isFetching ? 'Обновляем…' : 'Обновить', onClick: refreshAll }}
        >
          <TrackGrid tracks={wave.tracks.slice(0, 12)} />
        </Section>
      )}

      {q.isLoading && !hasWave && <TrackListSkeleton rows={8} />}
      {q.isError && !hasWave && (
        <EmptyState title="История не загрузилась" text={describeScError(q.error)} action={<Button onClick={() => void q.refetch()}>Повторить</Button>} />
      )}
      {!hasWave && q.data?.length === 0 && !waveQ.isLoading && <EmptyState title="В истории пока нет треков" />}
      {!!q.data?.length && (
        <Section title="Недавнее">
          <TrackList tracks={q.data} showAlbum={false} />
        </Section>
      )}
    </>
  )
}

function HomeBody() {
  const me = useScSession((x) => x.user?.id ?? 0)
  const setTitle = useChrome((c) => c.setTitle)
  const queryClient = useQueryClient()
  useEffect(() => setTitle('Для вас'), [setTitle])
  const q = useQuery({ queryKey: scKeys.selections(), queryFn: sc.getSelections, staleTime: 5 * 60_000 })
  const { q: waveQ, roll, refresh: refreshWave } = useScForYouWave(me, false)
  const wave = waveQ.data
  const hasWave = Boolean(wave && wave.tracks.length > 0)
  const selections = q.data?.filter((selection) => selection.playlists.length > 0) ?? []
  const [lead, ...rest] = selections

  const refreshAll = useCallback(() => {
    refreshWave()
    void queryClient.invalidateQueries({ queryKey: scKeys.selections() })
  }, [refreshWave, queryClient])

  const hasHero = hasWave || Boolean(lead?.playlists[0])

  return (
    <>
      {!hasHero && <PageHeader navigation title="Для вас" />}
      {q.isLoading && waveQ.isLoading && <CardsSkeleton />}
      {q.isError && !hasWave && (
        <EmptyState title="Подборки не загрузились" text={describeScError(q.error)} action={<Button onClick={refreshAll}>Повторить</Button>} />
      )}
      {q.data && !hasHero && !waveQ.isLoading && <EmptyState title="Подборок пока нет" />}

      {hasWave && wave ? (
        <MixHero
          title="Для вас"
          covers={pickRealTrackCovers(wave.tracks, 3)}
          onRefresh={refreshAll}
          refreshing={waveQ.isFetching}
          feature={{
            id: `wave:${me}:${roll}`,
            label: 'Свежая волна SoundCloud',
            subtitle: waveSubtitle(wave.seeds, wave.tracks.length),
            tracks: async () => wave.tracks,
          }}
        />
      ) : lead?.playlists[0] ? (
        <FeaturedSet
          key={lead.playlists[0].urn ?? lead.playlists[0].id}
          playlist={lead.playlists[0]}
          onRefresh={refreshAll}
          refreshing={q.isFetching || waveQ.isFetching}
        />
      ) : null}

      {hasWave && wave && (
        <Section
          title="Подобрано для вас"
          subtitle={waveSubtitle(wave.seeds, wave.tracks.length)}
          action={{ label: waveQ.isFetching ? 'Обновляем…' : 'Обновить', onClick: refreshAll }}
        >
          <TrackGrid tracks={wave.tracks.slice(0, 12)} />
        </Section>
      )}

      {lead && (hasWave ? lead.playlists.length > 0 : lead.playlists.length > 1) && (
        <Section title={lead.title}>
          <Carousel>
            {(hasWave ? lead.playlists : lead.playlists.slice(1)).map((p) => (
              <PlaylistCard key={`${p.id}_${p.urn ?? ''}`} playlist={p} />
            ))}
          </Carousel>
        </Section>
      )}
      {rest.map((sel) => (
        <Section key={sel.id} title={sel.title}>
          <Carousel>
            {sel.playlists.map((p) => (
              <PlaylistCard key={`${p.id}_${p.urn ?? ''}`} playlist={p} />
            ))}
          </Carousel>
        </Section>
      ))}
    </>
  )
}
