import { Heart } from 'lucide-react'
import { albumMenuItems } from '../albums/addMenu'
import { isInLibrary, likeLabel, toggleLibrary } from '../app/library'
import { showMenu } from '../app/menu'
import { openInSoundCloud } from '../sc/open'
import { useScSession } from '../sc/session'
import { isLocalTrack, serviceOf, type Track } from '../vk/models'
import { IconButton } from './controls'
import { IconPlus } from './Icons'
import { animateHeart } from './likeFeedback'
import { ServiceLogo } from './ServiceLogo'

interface Props {
  track: Track
  size: number
  iconSize: number
  className?: string
}

/** The heart: the service's own like — VK's «Моя музыка», SoundCloud's likes. */
export function HeartButton({ track, size, iconSize, className }: Props) {
  if (isLocalTrack(track)) return null
  const liked = isInLibrary(track)
  return (
    <IconButton className={className} size={size} active={liked} aria-pressed={liked} label={likeLabel(track, liked)}
      onClick={(event) => {
        animateHeart(event.currentTarget)
        void toggleLibrary(track)
      }}>
      <Heart size={iconSize} strokeWidth={2} fill={liked ? 'currentColor' : 'none'} />
    </IconButton>
  )
}

/** The plus: into one of Alcyrel's own albums, whatever the service. */
export function AlbumAddButton({ track, size, iconSize, className }: Props) {
  if (isLocalTrack(track)) return null
  return (
    <IconButton className={className} size={size} label="Добавить в альбом Alcyrel" onClick={(e) => showMenu(e, albumMenuItems([track]))}>
      <IconPlus size={iconSize} />
    </IconButton>
  )
}

export function SoundCloudTrackLink({ track, size, iconSize, className }: Props) {
  const browser = useScSession((state) => state.browser)
  if (!browser || serviceOf(track) !== 'sc' || !track.permalink) return null
  return (
    <IconButton className={className} size={size} label="Открыть трек в SoundCloud" onClick={() => void openInSoundCloud(track.permalink)}>
      <ServiceLogo id="sc" size={iconSize} />
    </IconButton>
  )
}
