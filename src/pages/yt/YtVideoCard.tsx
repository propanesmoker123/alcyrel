import { Clock3, MoreVertical } from 'lucide-react'
import { useState, type MouseEvent } from 'react'
import { openTrackMenu } from '../../app/trackActions'
import { useRouter } from '../../app/router'
import { toast } from '../../app/toast'
import { useUi } from '../../app/ui'
import { EqualizerBars, IconButton } from '../../components/controls'
import { IconPlay } from '../../components/Icons'
import { ServiceLogo } from '../../components/ServiceLogo'
import { formatTime } from '../../lib/format'
import { usePlayer } from '../../player/store'
import type { Playlist, Track } from '../../vk/models'
import { toggleYouTubeWatchLater } from '../../youtube/api'
import { useYtLocal } from '../../youtube/localStore'
import type { YtChannelItem } from '../../youtube/types'
import s from './yt.module.css'

/** Starts YouTube playback, enables related radio continuation, and opens NowPlaying on `Далее` (Queue). */
export function playYouTubeTracks(tracks: Track[], index: number, label = 'YouTube') {
  const chosen = tracks[index]
  if (!chosen) return
  usePlayer.getState().playList(tracks, index, {
    shuffle: false,
    source: {
      kind: 'mix',
      service: 'youtube',
      seed: chosen.youtubeId,
      label,
    },
  })
  const ui = useUi.getState()
  ui.setVideoTheater(true)
  ui.setTab('queue')
  ui.openNowPlaying()
}

/** No broken-image glyph or blank slot when an old thumbnail expires. */
function PreviewImage({ src, playlist = false }: { src?: string; playlist?: boolean }) {
  const [unavailable, setUnavailable] = useState<string>()
  const className = playlist ? s.playlistThumb : s.thumbImg
  return src && unavailable !== src ? (
    <img
      className={className}
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setUnavailable(src)}
    />
  ) : (
    <span className={`${className} ${s.missingArt}`} aria-hidden="true">
      <ServiceLogo id="youtube" size={44} tone="dark" shape="circle" />
    </span>
  )
}

export function YtVideoCard({
  track,
  list,
  index,
  sourceLabel,
  hideChannel = false,
}: {
  track: Track
  list: Track[]
  index: number
  sourceLabel?: string
  hideChannel?: boolean
}) {
  const isCurrent = usePlayer((p) => p.current?.key === track.key)
  const isPlaying = usePlayer((p) => p.current?.key === track.key && p.isPlaying)
  const push = useRouter((r) => r.push)
  const inWatchLater = useYtLocal((x) => x.isInWatchLater(track.key))

  const play = () => playYouTubeTracks(list, index, sourceLabel)

  const goChannel = () => {
    if (track.channelId) {
      push({ name: 'yt-channel', id: track.channelId, title: track.artist })
    } else {
      push({ name: 'yt-search', q: track.artist })
    }
  }

  const openMenu = (e: MouseEvent<HTMLElement>) => {
    openTrackMenu(e, track, {
      list,
      index,
      source: { kind: 'mix', service: 'youtube', seed: track.youtubeId, label: sourceLabel ?? 'YouTube' },
      extra: [
        {
          label: inWatchLater ? 'Убрать из «Смотреть позже»' : 'Смотреть позже',
          icon: <Clock3 size={16} strokeWidth={1.9} />,
          onSelect: () => {
            void toggleYouTubeWatchLater(track).then((added) => {
              toast(added ? 'Добавлено в «Смотреть позже»' : 'Убрано из «Смотреть позже»', added ? 'added' : 'removed')
            })
          },
        },
      ],
    })
  }

  const metaParts = [track.viewsText, track.publishedText].filter(Boolean)

  return (
    <article
      className={s.videoCard}
      onContextMenu={(e) => {
        e.preventDefault()
        openMenu(e)
      }}
    >
      <button
        type="button"
        className={s.thumbBtn}
        data-playing={(isCurrent && isPlaying) || undefined}
        aria-label={`Смотреть ${track.title}`}
        onClick={play}
      >
        <PreviewImage src={track.cover?.l ?? track.cover?.m ?? track.cover?.s} />
        <span className={s.thumbHoverOverlay} aria-hidden="true">
          <span className={s.playBadge}>
            {isCurrent && isPlaying ? <EqualizerBars playing height={16} /> : <IconPlay size={20} />}
          </span>
        </span>
        {(track.isLive || track.duration > 0) && (
          <span className={s.durationPill} data-live={track.isLive || undefined}>
            {track.isLive ? 'В ЭФИРЕ' : formatTime(track.duration)}
          </span>
        )}
      </button>

      <div className={s.cardBody}>
        {!hideChannel && (
          <button type="button" className={s.avatarBtn} aria-label={`Канал: ${track.artist}`} title={track.artist} onClick={goChannel}>
            {track.channelAvatar ? (
              <img className={s.avatarImg} src={track.channelAvatar} alt="" referrerPolicy="no-referrer" />
            ) : (
              <ServiceLogo id="youtube" size={28} tone="dark" shape="circle" />
            )}
          </button>
        )}

        <div className={s.cardText}>
          <button type="button" className={s.videoTitleBtn} title={track.title} onClick={play}>
            {track.title}
          </button>
          {!hideChannel && (
            <button type="button" className={`${s.channelBtn} truncate`} onClick={goChannel}>
              {track.artist}
            </button>
          )}
          {metaParts.length > 0 && <div className={`${s.metaText} truncate`}>{metaParts.join(' · ')}</div>}
        </div>

        <IconButton className={s.moreBtn} size={28} label="Действия с видео" onClick={openMenu}>
          <MoreVertical size={16} />
        </IconButton>
      </div>
    </article>
  )
}

export function YtPlaylistCard({ playlist }: { playlist: Playlist }) {
  const push = useRouter((r) => r.push)
  return (
    <button
      type="button"
      className={s.playlistCard}
      onClick={() => {
        if (playlist.youtubeId) {
          push({ name: 'yt-playlist', id: playlist.youtubeId, title: playlist.title })
        }
      }}
    >
      <PreviewImage src={playlist.cover} playlist />
      <div className={s.playlistTitle} title={playlist.title}>{playlist.title}</div>
      <div className={`${s.playlistMeta} truncate`}>
        {[playlist.ownerName, playlist.description].filter(Boolean).join(' · ')}
      </div>
    </button>
  )
}

export function YtChannelCard({ channel }: { channel: YtChannelItem }) {
  const push = useRouter((r) => r.push)
  return (
    <button
      type="button"
      className={s.channelCard}
      onClick={() => push({ name: 'yt-channel', id: channel.id, title: channel.name })}
    >
      {channel.avatar ? (
        <img className={s.channelCardAvatar} src={channel.avatar} alt="" referrerPolicy="no-referrer" />
      ) : (
        <ServiceLogo id="youtube" size={44} tone="dark" shape="circle" />
      )}
      <div>
        <div className={s.playlistTitle} title={channel.name}>{channel.name}</div>
        <div className={s.playlistMeta}>
          {[channel.handle, channel.subscribersText].filter(Boolean).join(' · ') || 'Канал YouTube'}
        </div>
      </div>
    </button>
  )
}
