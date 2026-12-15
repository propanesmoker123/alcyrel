import { AlertCircle, ListMusic, ListPlus, PencilLine, Shuffle, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from '../app/router'
import { useSheet } from '../app/sheetStore'
import { EmptyState } from '../components/cards'
import { Button, IconButton, Spinner } from '../components/controls'
import { IconPlay } from '../components/Icons'
import { PageHeader } from '../components/PageHeader'
import { TrackList } from '../components/TrackList'
import { loadLocalPlaylists, removePlaylist, useLocalPlaylists, type LocalPlaylist } from '../player/localPlaylists'
import { unpackTracks } from '../player/savedQueue'
import { playlistDate, trackCount, trackOrders } from '../player/shelf'
import { usePlayer } from '../player/store'
import { PlaylistEditor } from './PlaylistEditor'
import { playlistSource, SavedCatalog, Sleeve, sleeveColor } from './SavedCatalog'
import { ShelfBar, ShelfResult, useTrackView } from './ShelfBar'
import p from './personal.module.css'
import s from './SavedCatalog.module.css'

function load() {
  void loadLocalPlaylists().catch(() => { /* The store exposes a retry state. */ })
}

function SavedDetail({ playlist }: { playlist: LocalPlaylist }) {
  const page = useRef<HTMLDivElement>(null)
  const [editing, setEditing] = useState<LocalPlaylist | null>(null)
  const [saved, setSaved] = useState(false)
  const tracks = useMemo(() => unpackTracks(playlist), [playlist])
  const source = useMemo(() => playlistSource(playlist), [playlist])
  const title = playlist.title.trim() || 'Без названия'
  const view = useTrackView(tracks)
  const { count, term, visible, duration, busy } = view
  const queueMeta = useMemo(
    () => (term || view.order !== 'source' ? { kind: 'list' as const, label: source.label } : source),
    [term, view.order, source],
  )
  const subtitle = [
    busy ? 'Ищем…' : term ? 'Найдено: ' + trackCount(count) : trackCount(count),
    duration, !term && playlistDate(playlist.createdAt),
  ].filter(Boolean).join(' · ')
  const listen = (shuffle: boolean) => {
    if (!busy && count) usePlayer.getState().playList(visible, 0, { shuffle, source: queueMeta })
  }
  const closeEditor = (success: boolean) => {
    setEditing(null)
    if (success) {
      view.setQuery('')
      view.setOrder('source')
      setSaved(true)
    }
  }
  const remove = () => useSheet.getState().open({
    kind: 'confirm', title: 'Удалить плейлист?', danger: true, confirmLabel: 'Удалить',
    message: '«' + title + '» исчезнет с этого устройства. Очередь и треки на площадках сохранятся.',
    onConfirm: async () => {
      await removePlaylist(playlist.id)
      useRouter.getState().replace({ name: 'saved-queues' })
    },
  })
  return (
    <div className={s.detail} ref={page} onKeyDown={view.onKey} style={sleeveColor(playlist.id)}>
      <div className={s.hero}>
        <Sleeve list={playlist} large />
        <div className={s.heading}>
          <PageHeader title={title} subtitle={subtitle} />
          <div className={s.actions}>
            <Button data-local-play variant="primary" disabled={!count} onClick={() => listen(false)}>
              <IconPlay size={14} /> Слушать
            </Button>
            <Button variant="tinted" disabled={!count} title="Перемешать" aria-label="Перемешать" onClick={() => listen(true)}>
              <Shuffle size={16} aria-hidden /><span className={s.shuffleLabel}>Перемешать</span>
            </Button>
            {!!tracks.length && <IconButton label="Редактировать плейлист" aria-haspopup="dialog"
              onClick={() => { setSaved(false); setEditing(playlist) }}><PencilLine size={17} /></IconButton>}
            <IconButton label="Удалить плейлист" aria-haspopup="dialog" onClick={remove}><Trash2 size={17} /></IconButton>
          </div>
        </div>
      </div>
      {editing && <PlaylistEditor list={editing} onClose={closeEditor} />}
      {saved && <p className={s.saved} role="status">Плейлист сохранён. Очередь не менялась.</p>}
      {!tracks.length ? (
        <EmptyState icon={<ListMusic size={25} />} title="В плейлисте нет треков"
          text="Сохранённая подборка пуста. Вернитесь к списку, чтобы выбрать другую." action={
            <Button variant="tinted" onClick={() => useRouter.getState().replace({ name: 'saved-queues' })}>К плейлистам</Button>
          } />
      ) : <>
        <ShelfBar search={view} label="Поиск в плейлисте" placeholder="Трек, исполнитель или версия" orders={trackOrders}
          order={view.order} onOrder={view.setOrder} enter={() => page.current?.querySelector<HTMLButtonElement>('[data-local-play]')?.focus()}>
          {(term || view.order !== 'source') && <IconButton label="Сохранить подборку в новый плейлист" aria-haspopup="dialog"
            disabled={!count} onClick={() => { if (count) useSheet.getState().open({ kind: 'save-queue', tracks: visible }) }}>
            <ListPlus size={19} />
          </IconButton>}
        </ShelfBar>
        {count ? <TrackList tracks={visible} markService queueSource={visible} queueMeta={queueMeta} />
          : <ShelfResult search={view} message="Проверьте название трека, имя исполнителя или версию." />}
      </>}
    </div>
  )
}

export function SavedQueues({ id }: { id?: string }) {
  const { lists, error } = useLocalPlaylists()
  useEffect(load, [])
  if (error) return (
    <div className={p.notice} role="alert">
      <EmptyState icon={<AlertCircle size={25} />} title="Не удалось прочитать плейлисты"
        text="Список не загружен. Сохранённые данные не изменились."
        action={<Button variant="tinted" onClick={load}>Повторить</Button>} />
    </div>
  )
  if (!lists) return <Spinner />
  if (id === undefined) return <SavedCatalog lists={lists} />
  const found = lists.filter(p => p.id === id)
  if (found.length !== 1) return (
    <EmptyState icon={<ListMusic size={25} />} title={found.length ? 'Не удалось выбрать плейлист' : 'Плейлист не найден'}
      text={found.length ? 'У нескольких подборок совпал идентификатор. Ничего не изменено.' : 'Возможно, эту подборку уже удалили.'}
      action={<Button variant="tinted" onClick={() => useRouter.getState().replace({ name: 'saved-queues' })}>К плейлистам</Button>} />
  )
  return <SavedDetail key={id} playlist={found[0]} />
}
