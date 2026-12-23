import { useQuery } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Spinner } from '../components/controls'
import { IconLyrics } from '../components/Icons'
import { AnimatedLyrics } from '../lyrics/AnimatedLyrics'
import lyCss from '../lyrics/AnimatedLyrics.module.css'
import { usePlayer } from '../player/store'
import { describeError } from '../vk/errors'
import { serviceOf } from '../vk/models'
import { getYouTubeCaptions } from '../youtube/api'
import { useYtLocal } from '../youtube/localStore'
import { findLyrics, lyricsProblem } from './lyrics'
import { lyricsQueryKey } from '../lyrics/cache'
import { checkedLyrics } from '../lyrics/quality'
import { queryClient } from './queryClient'
import s from './SidePanels.module.css'

export { QueuePanel } from './QueuePanel'

export function LyricsPanel({ theater }: { theater?: boolean } = {}) {
  const track = usePlayer((p) => p.current)
  const ytCaptionLang = useYtLocal((y) => y.captionLang)
  const isYt = !!track && serviceOf(track) === 'youtube'
  const fromVk = !!track && serviceOf(track) !== 'vk'
  const [refreshingKey, setRefreshingKey] = useState<string | null>(null)
  const [ytMode, setYtMode] = useState<'song' | 'captions'>('song')
  const refreshing = refreshingKey === track?.key

  useEffect(() => {
    setYtMode('song')
  }, [track?.key])

  const q = useQuery({
    queryKey: lyricsQueryKey(track),
    queryFn: () => findLyrics(track!),
    enabled: !!track,
    staleTime: query => query.state.data ? Infinity : 30_000,
    gcTime: 3 * 60_000,
  })
  const captionsQ = useQuery({
    queryKey: ['yt-captions', track?.key, ytCaptionLang ?? ''],
    queryFn: async () => checkedLyrics(await getYouTubeCaptions(track!, ytCaptionLang), track!.duration),
    enabled: isYt && !!track,
    staleTime: Infinity,
  })

  const songLyrics = q.data
  const hasSongLyrics = Boolean(songLyrics?.lines.length)
  const captionLyrics = isYt ? captionsQ.data : null
  const hasCaptions = Boolean(captionLyrics?.lines.length)
  const showingCaptions = isYt && hasCaptions && (ytMode === 'captions' || !hasSongLyrics)
  const lyrics = showingCaptions ? captionLyrics : songLyrics

  const forceRefresh = async () => {
    if (!track || refreshing) return
    const target = track
    setRefreshingKey(target.key)
    try {
      const fresh = await findLyrics(target, { force: true })
      queryClient.setQueryData(lyricsQueryKey(target), fresh)
      if (serviceOf(target) === 'youtube') {
        const lang = useYtLocal.getState().captionLang
        const freshCaps = checkedLyrics(await getYouTubeCaptions(target, lang), target.duration)
        if (freshCaps?.lines.length) queryClient.setQueryData(['yt-captions', target.key, lang ?? ''], freshCaps)
      }
    } catch {
      /* keep previous lyrics or empty state on transient refresh error */
    } finally {
      setRefreshingKey((cur) => (cur === target.key ? null : cur))
    }
  }

  if (!track) return null
  const issue = lyricsProblem(track.key)
  if ((!hasCaptions && q.isLoading) || (isYt && !hasSongLyrics && captionsQ.isLoading)) {
    return (
      <div className={s.empty}>
        <Spinner />
        <span role="status" className={s.emptySub}>Ищем текст для этой версии…</span>
      </div>
    )
  }
  if (!showingCaptions && lyrics?.instrumental) {
    return (
      <div className={s.empty}>
        <div className={s.emptyBadge}>
          <IconLyrics size={24} />
        </div>
        <span className={s.emptyTitle}>Инструментальный трек</span>
        <span className={s.emptySub}>Источник отметил запись как инструментальную.</span>
        {lyrics.credits && <div className={s.credits}>{lyrics.credits}</div>}
        <button type="button" className={lyCss.actionPill} disabled={refreshing} onClick={() => void forceRefresh()}>
          <RefreshCw size={12} />{refreshing ? 'Ищем…' : 'Проверить снова'}
        </button>
      </div>
    )
  }

  if ((q.isError && !showingCaptions) || !lyrics?.lines.length) {
    return (
      <div className={s.empty}>
        <div className={s.emptyBadge}>
          <IconLyrics size={24} />
        </div>
        <span className={s.emptyTitle}>
          {q.isError ? describeError(q.error) : issue === 'unavailable' ? 'Источники недоступны' :
            isYt ? 'Текст и субтитры не найдены' : 'Нет текста для этой версии'}
        </span>
        {!q.isError && (
          <span className={s.emptySub}>
            {issue === 'unavailable' ? 'Проверьте подключение и попробуйте снова.' :
              issue === 'partial' || captionsQ.isError ? 'Не все источники ответили. Повторите поиск позже.' :
                'Надёжного совпадения по исполнителю, названию и версии пока нет.'}
          </span>
        )}
        <div className={lyCss.actionRow}>
          <button
            type="button"
            className={lyCss.actionPill}
            disabled={refreshing}
            onClick={() => void forceRefresh()}
          >
            <RefreshCw size={12} />
            {refreshing ? 'Ищем…' : 'Проверить снова'}
          </button>
        </div>
      </div>
    )
  }

  const footer = (
    <div className={lyCss.metaBarActions}>
      {isYt && hasSongLyrics && hasCaptions && (
        <>
          <button
            type="button"
            className={lyCss.actionPill}
            aria-pressed={!showingCaptions}
            onClick={() => setYtMode('song')}
          >
            Текст песни
          </button>
          <button
            type="button"
            className={lyCss.actionPill}
            aria-pressed={showingCaptions}
            onClick={() => setYtMode('captions')}
          >
            Субтитры
          </button>
        </>
      )}
      <button
        type="button"
        className={lyCss.actionPill}
        disabled={refreshing}
        onClick={() => void forceRefresh()}
      >
        <RefreshCw size={12} />
        {refreshing ? 'Ищем…' : 'Обновить'}
      </button>
    </div>
  )

  return <AnimatedLyrics key={`${track.key}:${showingCaptions ? 'cc' : 'song'}:${lyrics.synced ? 'timed' : 'plain'}`} track={track} lyrics={lyrics} fromVk={fromVk} theater={theater} footer={footer} />
}
