import { useQuery } from '@tanstack/react-query'
import { Button } from '../../components/controls'
import { Carousel, CardsSkeleton, EmptyState, PlaylistCard, Section, TrackListSkeleton } from '../../components/cards'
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

function BrowserHome() {
  const me = useScSession((x) => x.user?.id)
  const q = useQuery({ queryKey: ['sc-recently-played', me], queryFn: sc.getRecentlyPlayed })
  return (
    <>
      <PageHeader title="Недавнее в SoundCloud" />
      {q.isLoading && <TrackListSkeleton rows={8} />}
      {q.isError && <EmptyState title="История не загрузилась" text={describeScError(q.error)} action={<Button onClick={() => void q.refetch()}>Повторить</Button>} />}
      {q.data?.length === 0 && <EmptyState title="В истории пока нет треков" />}
      {!!q.data?.length && <TrackList tracks={q.data} showAlbum={false} />}
    </>
  )
}

function HomeBody() {
  const q = useQuery({ queryKey: scKeys.selections(), queryFn: sc.getSelections, staleTime: 5 * 60_000 })
  return (
    <>
      <PageHeader title="Для вас" />
      {q.isLoading && <CardsSkeleton />}
      {q.isError && <EmptyState title="Подборки не загрузились" text={describeScError(q.error)} action={<Button onClick={() => void q.refetch()}>Повторить</Button>} />}
      {q.data && q.data.length === 0 && <EmptyState title="Подборок пока нет" text="Ставьте лайки и подписывайтесь на артистов — SoundCloud подберёт музыку." />}
      {q.data?.map((sel) => (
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
