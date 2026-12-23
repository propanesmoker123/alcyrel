import type { CSSProperties } from 'react'
import { Artwork } from '../components/Artwork'
import { IconBackward, IconForward, IconPause, IconPlay } from '../components/Icons'
import { IconButton, PlaybackLoader } from '../components/controls'
import { formatTime } from '../lib/format'
import { usePlayer } from '../player/store'
import type { Track } from '../vk/models'
import s from './DrawerTransport.module.css'

interface Props {
  track: Track
  cover?: string
  tint?: CSSProperties
  playing: boolean
  loading: boolean
  locked: boolean
  remote: boolean
  close: () => void
  previous: () => void
  toggle: () => void
  next: () => void
}

/** A readout, not another seek control. Keep the actual timeline and its
 * A–B selection mounted while the modal panel owns keyboard focus. */
function Elapsed({ length }: { length: number }) {
  const elapsed = usePlayer(state => Math.floor(state.position))
  const duration = usePlayer(state => state.duration) || length
  if (!(duration > 0) || !Number.isFinite(duration) || !Number.isFinite(elapsed)) return null
  const seconds = Math.max(0, Math.min(elapsed, duration))
  return <>
    <span className={s.time} aria-hidden>{formatTime(seconds)}</span>
    <div className={s.meter} aria-hidden>
      <i style={{ transform: 'scaleX(' + seconds / duration + ')' }} />
    </div>
  </>
}

/** On narrow audio layouts the regular stage is inert. Keep transport in
 * the drawer, using the same artwork, lock state and player actions. */
export function DrawerTransport({
  track, cover, tint, playing, loading, locked, remote, close, previous, toggle, next,
}: Props) {
  const title = track.title || 'Без названия'
  const detail = remote ? 'На другом устройстве' : track.artist
  return (
    <div className={s.dock} style={tint} role="group" aria-label="Управление воспроизведением" data-drawer-transport="">
      <button type="button" className={s.track} onClick={close} data-tip="Вернуться к плееру"
        aria-label={'Вернуться к плееру: ' + [title, detail].filter(Boolean).join(' — ')}>
        <Artwork src={cover} size={36} radius={9} seed={track.key} className={s.thumb} />
        <span className={s.description}>
          <strong dir="auto">{title}</strong>
          {detail && <span dir="auto">{detail}</span>}
        </span>
      </button>
      {!loading && <Elapsed length={track.duration} />}
      <div className={s.buttons}>
        <IconButton plain size={34} label="Предыдущий" disabled={locked} onClick={previous}><IconBackward size={21} /></IconButton>
        <IconButton plain size={38} label={playing || loading ? 'Пауза' : 'Играть'} className={s.primary} aria-busy={loading || undefined} onClick={toggle}>
          {loading ? <PlaybackLoader size={18} /> : <span className={s.symbol} key={playing ? 'pause' : 'play'}>
            {playing ? <IconPause size={23} /> : <IconPlay size={23} />}
          </span>}
        </IconButton>
        <IconButton plain size={34} label="Следующий" disabled={locked} onClick={next}><IconForward size={21} /></IconButton>
      </div>
    </div>
  )
}
