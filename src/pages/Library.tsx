import { Download, LibraryBig, RotateCw, Shuffle } from 'lucide-react'
import { useMemo, useState } from 'react'
import { myTracksKey } from '../app/library'
import { ActionButton, Button } from '../components/controls'
import { ExpandableSearch } from '../components/ExpandableSearch'
import { EmptyState, TrackListSkeleton } from '../components/cards'
import { IconPlay } from '../components/Icons'
import { PageHeader } from '../components/PageHeader'
import { TrackList } from '../components/TrackList'
import { confirmAndDownloadTracks } from '../lib/downloads'
import { filterTracks, formatLongDuration, pluralRu } from '../lib/format'
import { useAllPages, useRefetchOnFocus } from '../lib/hooks'
import { usePlayer } from '../player/store'
import * as vk from '../vk/api'
import { describeError } from '../vk/errors'
import s from './pages.module.css'

export function Library() {
  const me = vk.getMeId()
  const q = useAllPages(myTracksKey(), (offset) => vk.getTracks(me, offset, 500), {
    staleTime: 15_000,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
  })
  useRefetchOnFocus(() => {
    if (!q.isFetching) void q.refetch()
  }, me > 0)
  const [filter, setFilter] = useState('')
  const shown = useMemo(() => filterTracks(q.items, filter), [q.items, filter])
  const totalSec = useMemo(() => q.items.reduce((n, t) => n + t.duration, 0), [q.items])
  const playable = shown.filter((t) => t.playable)

  return (
    <>
      <PageHeader navigation
        title="Моя музыка"
        subtitle={q.total ? `${q.total} ${pluralRu(q.total, 'трек', 'трека', 'треков')} · ${formatLongDuration(totalSec)}${q.hasNextPage ? ' · загружаем…' : ''}` : undefined}
        actions={<>
          <ExpandableSearch label="Найти в моей музыке" value={filter} onChange={setFilter} />
          <ActionButton primary label="Слушать" disabled={!playable.length} onClick={() => usePlayer.getState().playList(shown, 0, { shuffle: false })}>
            <IconPlay size={16} />
          </ActionButton>
          <ActionButton label="Перемешать" disabled={!playable.length} onClick={() => usePlayer.getState().playList(shown, 0, { shuffle: true })}>
            <Shuffle size={17} aria-hidden />
          </ActionButton>
          <ActionButton label="Скачать все" disabled={!playable.length} onClick={() => confirmAndDownloadTracks(shown, 'Моя музыка')}>
            <Download size={16} aria-hidden />
          </ActionButton>
          <ActionButton label="Обновить список" disabled={q.isFetching} onClick={() => void q.refetch()}>
            <RotateCw size={16} className={q.isFetching && !q.isLoading ? s.spin : undefined} aria-hidden />
          </ActionButton>
        </>}
      />
      {q.isLoading && <TrackListSkeleton rows={10} />}
      {q.isError && q.items.length === 0 && (
        <EmptyState
          icon={<LibraryBig size={26} />}
          title="Не удалось загрузить музыку"
          text={describeError(q.error)}
          action={<Button variant="tinted" onClick={() => void q.refetch()}>Повторить</Button>}
        />
      )}
      {!q.isLoading && !q.isError && q.items.length === 0 && (
        <EmptyState icon={<LibraryBig size={26} />} title="Треков пока нет" />
      )}
      {q.items.length > 0 && shown.length === 0 && <EmptyState title="Совпадений нет" action={<Button onClick={() => setFilter('')}>Очистить фильтр</Button>} />}
      {shown.length > 0 && <TrackList tracks={shown} />}
      {q.isError && q.items.length > 0 && (
        <div className={s.hint}>
          Часть треков не загрузилась: {describeError(q.error)}{' '}
          <Button variant="tinted" onClick={() => void q.fetchNextPage()}>
            Повторить
          </Button>
        </div>
      )}
    </>
  )
}
