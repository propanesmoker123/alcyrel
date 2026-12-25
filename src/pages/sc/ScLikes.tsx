import { Download, Heart, RotateCw, Shuffle } from 'lucide-react'
import { useMemo, useState } from 'react'
import { ActionButton, Button } from '../../components/controls'
import { ExpandableSearch } from '../../components/ExpandableSearch'
import { EmptyState, TrackListSkeleton } from '../../components/cards'
import { IconPlay } from '../../components/Icons'
import { PageHeader } from '../../components/PageHeader'
import { TrackList } from '../../components/TrackList'
import { confirmAndDownloadTracks } from '../../lib/downloads'
import { filterTracks, pluralRu } from '../../lib/format'
import { useRefetchOnFocus } from '../../lib/hooks'
import { usePlayer } from '../../player/store'
import * as sc from '../../sc/api'
import { describeScError } from '../../sc/errors'
import { scKeys, useAllCursorPages } from '../../sc/queries'
import { useScSession } from '../../sc/session'
import { ScGate } from './ScGate'
import s from '../pages.module.css'

export function ScLikes() {
  return (
    <ScGate>
      <LikesBody />
    </ScGate>
  )
}

function LikesBody() {
  // 0 until the profile came: nothing is asked for «user 0»
  const me = useScSession((x) => x.user?.id ?? 0)
  const q = useAllCursorPages(scKeys.likes(me), (cursor) => sc.getLikes(me, cursor), {
    max: 2000,
    enabled: me > 0,
    staleTime: 15_000,
    refetchOnMount: true,
  })
  useRefetchOnFocus(() => {
    if (!q.isFetching) void q.refetch()
  }, me > 0)
  const [filter, setFilter] = useState('')
  const shown = useMemo(() => filterTracks(q.items, filter), [q.items, filter])
  const playable = useMemo(() => shown.filter((t) => t.playable), [shown])
  const n = q.items.length
  if (!me) {
    return (
      <>
        <PageHeader navigation title="Лайки" />
        <TrackListSkeleton rows={10} />
      </>
    )
  }
  return (
    <>
      <PageHeader
        navigation
        title="Лайки"
        subtitle={n ? `${n} ${pluralRu(n, 'трек', 'трека', 'треков')}${q.hasNextPage ? '…' : ''}` : undefined}
        actions={
          <>
            {n > 0 && (
              <>
                <ExpandableSearch label="Найти в лайках SoundCloud" value={filter} onChange={setFilter} />
                <ActionButton
                  primary
                  label="Слушать"
                  disabled={!playable.length}
                  onClick={() => usePlayer.getState().playList(shown, 0, { shuffle: false, source: { kind: 'list', service: 'sc', label: 'Лайки SoundCloud' } })}
                >
                  <IconPlay size={16} aria-hidden />
                </ActionButton>
                <ActionButton
                  label="Перемешать"
                  disabled={!playable.length}
                  onClick={() => usePlayer.getState().playList(shown, 0, { shuffle: true, source: { kind: 'list', service: 'sc', label: 'Лайки SoundCloud' } })}
                >
                  <Shuffle size={17} aria-hidden />
                </ActionButton>
                <ActionButton
                  label="Скачать все"
                  disabled={!playable.length}
                  onClick={() => confirmAndDownloadTracks(shown, 'Лайки SoundCloud')}
                >
                  <Download size={16} aria-hidden />
                </ActionButton>
              </>
            )}
            <ActionButton label="Обновить список" disabled={q.isFetching} onClick={() => void q.refetch()}>
              <RotateCw size={16} className={q.isFetching && !q.isLoading ? s.spin : undefined} aria-hidden />
            </ActionButton>
          </>
        }
      />
      {q.isLoading && <TrackListSkeleton rows={10} />}
      {q.isError && !n && <EmptyState title="Лайки не загрузились" text={describeScError(q.error)} action={<Button onClick={() => void q.refetch()}>Повторить</Button>} />}
      {q.data && !n && !q.isError && <EmptyState icon={<Heart size={26} />} title="Лайков пока нет" />}
      {n > 0 && shown.length === 0 && (
        <EmptyState title="Совпадений нет" action={<Button onClick={() => setFilter('')}>Очистить фильтр</Button>} />
      )}
      {shown.length > 0 && <TrackList tracks={shown} showAlbum={false} />}
    </>
  )
}
