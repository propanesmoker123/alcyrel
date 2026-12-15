import { useQuery } from '@tanstack/react-query'
import { Search as SearchIcon } from 'lucide-react'
import { useRouter } from '../../app/router'
import { Artwork } from '../../components/Artwork'
import { Carousel, EmptyState, PlaylistCard, Section, TrackListSkeleton } from '../../components/cards'
import { SearchHeader, SearchPrompt, useResultScope } from '../../components/SearchResults'
import { Button } from '../../components/controls'
import { TrackList } from '../../components/TrackList'
import { useDebounced } from '../../lib/hooks'
import * as sc from '../../sc/api'
import { describeScError } from '../../sc/errors'
import { scKeys } from '../../sc/queries'
import { ScGate } from './ScGate'
import c from './sc.module.css'

export function ScSearch({ q }: { q: string }) {
  return (
    <ScGate>
      <SearchBody q={q} />
    </ScGate>
  )
}

function SearchBody({ q }: { q: string }) {
  const term = useDebounced(q.trim(), 300)
  const enabled = term.length > 1
  const push = useRouter((r) => r.push)
  const res = useQuery({ queryKey: scKeys.search(term), queryFn: () => sc.search(term), enabled })

  const d = res.data
  const scope = useResultScope(term, [
    ['tracks', 'Треки', d?.tracks.length ?? 0],
    ['users', 'Артисты', d?.users.length ?? 0],
    ['lists', 'Подборки', d?.playlists.length ?? 0],
  ])
  if (!enabled) {
    return (
      <>
        <SearchHeader service="SoundCloud" term="" />
        <SearchPrompt short={!!term} text="Найдите трек, артиста или плейлист в SoundCloud." />
      </>
    )
  }
  return (
    <>
      <SearchHeader service="SoundCloud" term={term} />
      {scope.buttons}
      {res.isLoading && <TrackListSkeleton />}
      {res.isError && <EmptyState title="Поиск не удался" text={describeScError(res.error)} action={<Button onClick={() => void res.refetch()}>Повторить</Button>} />}
      {d && !d.tracks.length && !d.users.length && !d.playlists.length && <EmptyState icon={<SearchIcon size={24} />} title="Ничего не нашлось" text="Попробуйте другое написание или имя артиста." />}
      {scope.includes('users') && d && d.users.length > 0 && (
        <Section title="Артисты">
          <Carousel card={120}>
            {d.users.map((u) => (
              <button key={u.id} type="button" className={c.person} onClick={() => push({ name: 'sc-user', id: u.id, title: u.name })}>
                <Artwork src={u.avatar ?? undefined} size={96} radius={48} seed={u.name} />
                <span className={`${c.personName} truncate`}>{u.name}</span>
              </button>
            ))}
          </Carousel>
        </Section>
      )}
      {scope.includes('lists') && d && d.playlists.length > 0 && (
        <Section title="Плейлисты и альбомы">
          <Carousel>
            {d.playlists.map((p) => (
              <PlaylistCard key={`${p.id}_${p.urn ?? ''}`} playlist={p} />
            ))}
          </Carousel>
        </Section>
      )}
      {scope.includes('tracks') && d && d.tracks.length > 0 && (
        <Section title="Треки">
          <TrackList tracks={d.tracks} showAlbum={false} />
        </Section>
      )}
    </>
  )
}
