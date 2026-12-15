import { useQuery } from '@tanstack/react-query'
import { useEffect } from 'react'
import { useChrome } from '../../app/chrome'
import { Button } from '../../components/controls'
import type { Playlist } from '../../vk/models'
import { pickRealTrackCovers } from '../../lib/covers'
import { Carousel, CardsSkeleton, EmptyState, MixHero, PlaylistCard, playlistSubtitle, Section, TrackListSkeleton, usePlaylistCovers } from '../../components/cards'
import { PageHeader } from '../../components/PageHeader'
import { TrackList } from '../../components/TrackList'
import * as sc from '../../sc/api'
import { describeScError } from '../../sc/errors'
import { scKeys } from '../../sc/queries'
import { useScSession } from '../../sc/session'
import { ScGate } from './ScGate'

export function ScHome() {
  const browser = useScSession((x) => x.browser)
  return (
    <ScGate>
      {browser ? <BrowserHome /> : <HomeBody />}
    </ScGate>
  )
}

function FeaturedSet({ playlist }: { playlist: Playlist }) {
  const art = usePlaylistCovers(playlist)
  const covers = [...(art.src ? [art.src] : []), ...(art.mosaic ?? [])]
  return (
    <MixHero
      title="Для вас"
      covers={covers}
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
  const me = useScSession((x) => x.user?.id)
  const setTitle = useChrome((c) => c.setTitle)
  const q = useQuery({ queryKey: ['sc-recently-played', me], queryFn: sc.getRecentlyPlayed })
  const hasPlayable = Boolean(q.data?.some(t => t.playable))
  useEffect(() => setTitle(hasPlayable ? 'Для вас' : 'Недавнее в SoundCloud'), [setTitle, hasPlayable])
  return (
    <>
      {hasPlayable && q.data ? (
        <MixHero
          title="Для вас"
          covers={pickRealTrackCovers(q.data, 3)}
          feature={{ id: `recent:${me}`, label: 'Недавнее в SoundCloud', tracks: async () => q.data }}
        />
      ) : <PageHeader title="Недавнее в SoundCloud" />}
      {q.isLoading && <TrackListSkeleton rows={8} />}
      {q.isError && <EmptyState title="История не загрузилась" text={describeScError(q.error)} action={<Button onClick={() => void q.refetch()}>Повторить</Button>} />}
      {q.data?.length === 0 && <EmptyState title="В истории пока нет треков" />}
      {!!q.data?.length && <TrackList tracks={q.data} showAlbum={false} />}
    </>
  )
}

function HomeBody() {
  const setTitle = useChrome((c) => c.setTitle)
  useEffect(() => setTitle('Для вас'), [setTitle])
  const q = useQuery({ queryKey: scKeys.selections(), queryFn: sc.getSelections, staleTime: 5 * 60_000 })
  const [lead, ...rest] = q.data?.filter(selection => selection.playlists.length > 0) ?? []
  return (
    <>
      {!lead && <PageHeader title="Для вас" />}
      {q.isLoading && <CardsSkeleton />}
      {q.isError && <EmptyState title="Подборки не загрузились" text={describeScError(q.error)} action={<Button onClick={() => void q.refetch()}>Повторить</Button>} />}
      {q.data && !lead && <EmptyState title="Подборок пока нет" text="Ставьте лайки и подписывайтесь на артистов — SoundCloud подберёт музыку." />}
      {lead?.playlists[0] && <FeaturedSet key={lead.playlists[0].urn ?? lead.playlists[0].id} playlist={lead.playlists[0]} />}
      {lead && lead.playlists.length > 1 && (
        <Section title={lead.title} subtitle={lead.description}>
          <Carousel>
            {lead.playlists.slice(1).map((p) => <PlaylistCard key={`${p.id}_${p.urn ?? ''}`} playlist={p} />)}
          </Carousel>
        </Section>
      )}
      {rest.map((sel) => (
        <Section key={sel.id} title={sel.title} subtitle={sel.description}>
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
