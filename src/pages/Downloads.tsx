import { Download, FolderOpen, RotateCw, Shuffle } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { EmptyState, TrackListSkeleton } from '../components/cards'
import { ActionButton, Button } from '../components/controls'
import { ExpandableSearch } from '../components/ExpandableSearch'
import { IconPlay } from '../components/Icons'
import { PageHeader } from '../components/PageHeader'
import { TrackList } from '../components/TrackList'
import {
  formatBytes,
  getDefaultDownloadDir,
  refreshLocalDownloads,
  revealDownload,
  useDownloads,
} from '../lib/downloads'
import { filterTracks, formatLongDuration, pluralRu } from '../lib/format'
import { useSettings } from '../lib/settings'
import { usePlayer } from '../player/store'
import d from './Downloads.module.css'
import s from './pages.module.css'

export function Downloads() {
  const localTracks = useDownloads((x) => x.localTracks)
  const localLoading = useDownloads((x) => x.localLoading)
  const localLoaded = useDownloads((x) => x.localLoaded)
  const localError = useDownloads((x) => x.localError)
  const downloadDir = useSettings((st) => st.downloadDir)

  const [defaultDir, setDefaultDir] = useState('')
  const [filter, setFilter] = useState('')

  useEffect(() => {
    void refreshLocalDownloads()
  }, [downloadDir])

  useEffect(() => {
    if (downloadDir.trim()) return
    let alive = true
    void getDefaultDownloadDir()
      .then((dir) => {
        if (alive) setDefaultDir(dir)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [downloadDir])

  const activeDir = downloadDir.trim() || defaultDir
  const shown = useMemo(() => filterTracks(localTracks, filter), [localTracks, filter])
  const playable = useMemo(() => shown.filter((t) => t.playable), [shown])
  const totalSec = useMemo(() => localTracks.reduce((n, t) => n + t.duration, 0), [localTracks])
  const totalBytes = useMemo(() => localTracks.reduce((n, t) => n + (t.localBytes ?? 0), 0), [localTracks])
  const source = useMemo(() => ({ kind: 'list' as const, label: 'Загрузки' }), [])

  const statsText = useMemo(() => {
    if (localTracks.length === 0) return ''
    const parts = [
      `${localTracks.length} ${pluralRu(localTracks.length, 'трек', 'трека', 'треков')}`,
      totalSec > 0 ? formatLongDuration(totalSec) : null,
      totalBytes > 0 ? formatBytes(totalBytes) : null,
    ].filter(Boolean)
    return parts.join(' · ')
  }, [localTracks.length, totalSec, totalBytes])

  const subtitle =
    statsText || activeDir ? (
      <span className={d.subRow}>
        {statsText && <span>{statsText}</span>}
        {activeDir && (
          <span className={d.dirBadge} data-tip={activeDir}>
            <FolderOpen size={12} strokeWidth={2} aria-hidden />
            <span className={`${d.dirText} truncate`}>{activeDir}</span>
          </span>
        )}
      </span>
    ) : undefined

  return (
    <>
      <PageHeader
        navigation
        title="Загрузки"
        subtitle={subtitle}
        actions={
          <>
            <ExpandableSearch label="Найти в загрузках" value={filter} onChange={setFilter} />
            <ActionButton
              primary
              label="Слушать"
              disabled={!playable.length}
              onClick={() => usePlayer.getState().playList(shown, 0, { shuffle: false, source })}
            >
              <IconPlay size={16} />
            </ActionButton>
            <ActionButton
              label="Перемешать"
              disabled={!playable.length}
              onClick={() => usePlayer.getState().playList(shown, 0, { shuffle: true, source })}
            >
              <Shuffle size={17} aria-hidden />
            </ActionButton>
            <ActionButton label="Открыть папку" onClick={() => void revealDownload()}>
              <FolderOpen size={16} aria-hidden />
            </ActionButton>
            <ActionButton
              label="Обновить"
              disabled={localLoading}
              onClick={() => void refreshLocalDownloads()}
            >
              <RotateCw size={16} className={localLoading && localLoaded ? s.spin : undefined} aria-hidden />
            </ActionButton>
          </>
        }
      />

      {localLoading && !localLoaded && <TrackListSkeleton rows={8} />}

      {localError && localTracks.length === 0 && (
        <EmptyState
          icon={<Download size={26} />}
          title="Не удалось открыть загрузки"
          text={localError}
          action={
            <Button variant="tinted" onClick={() => void refreshLocalDownloads()}>
              Повторить
            </Button>
          }
        />
      )}

      {localLoaded && !localError && localTracks.length === 0 && (
        <EmptyState
          icon={<Download size={26} />}
          title="Скачанных треков пока нет"
          text="Скачивайте треки из VK Музыки и SoundCloud через меню «•••» — они появятся здесь и будут играть даже без интернета."
          action={
            <Button variant="tinted" onClick={() => void revealDownload()}>
              Открыть папку
            </Button>
          }
        />
      )}

      {localTracks.length > 0 && shown.length === 0 && (
        <EmptyState
          title="Совпадений нет"
          action={<Button onClick={() => setFilter('')}>Очистить фильтр</Button>}
        />
      )}

      {shown.length > 0 && <TrackList tracks={shown} queueMeta={source} />}
    </>
  )
}
