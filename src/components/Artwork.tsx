import { useState, type CSSProperties, type ImgHTMLAttributes } from 'react'
import { resolveArtworkSrc, useArtworkSrc } from '../lib/artworkProxy'
import { useNetworkProxy } from '../lib/networkProxy'
import { IconNote } from './Icons'
import s from './controls.module.css'

const PALETTES: [string, string][] = [
  ['#5e5ce6', '#bf5af2'],
  ['#ff375f', '#ff9f0a'],
  ['#0a84ff', '#40cbe0'],
  ['#30d158', '#0a84ff'],
  ['#bf5af2', '#ff375f'],
  ['#ff9f0a', '#ffd60a'],
  ['#64d2ff', '#5e5ce6'],
]

function hash(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0
  return Math.abs(h)
}

export function fallbackGradient(seed: string): string {
  const [a, b] = PALETTES[hash(seed) % PALETTES.length]
  return `linear-gradient(135deg, ${a}, ${b})`
}

interface ArtworkProps {
  src?: string
  /** Keep the last decoded cover underneath until the next one has loaded. */
  crossfade?: boolean
  mosaic?: string[]
  size: number | string
  radius?: number | string
  seed?: string
  alt?: string
  className?: string
  style?: CSSProperties
}

/** For service images with their own layout or fallback. */
export function ServiceImage({ src, ...props }: Omit<ImgHTMLAttributes<HTMLImageElement>, 'srcSet' | 'title'>) {
  const resolved = useArtworkSrc(src)
  return <img {...props} src={resolved} />
}

export function Artwork({ src: original, crossfade = false, mosaic, size, radius, seed = '', alt = '', className, style }: ArtworkProps) {
  const routing = useNetworkProxy()
  const src = resolveArtworkSrc(original, routing)
  const [loaded, setLoaded] = useState<string | null>(null)
  const [previous, setPrevious] = useState<string | null>(null)
  const [failed, setFailed] = useState<Record<string, true>>({})
  const [proxyRev, setProxyRev] = useState(routing.revision)
  if (proxyRev !== routing.revision) {
    setProxyRev(routing.revision)
    if (Object.keys(failed).length > 0) setFailed({})
  }
  const dim = typeof size === 'number' ? `${size}px` : size
  const rad = radius === undefined ? undefined : typeof radius === 'number' ? `${radius}px` : radius
  const showImg = !!src && !failed[src]
  const mosaicFallback = !showImg && mosaic?.length && mosaic.length < 4 ? resolveArtworkSrc(mosaic[0], routing) : undefined
  const activeSrc = showImg ? src : mosaicFallback && !failed[mosaicFallback] ? mosaicFallback : undefined
  const behind = crossfade && activeSrc && (loaded !== activeSrc ? loaded : previous)
  const tiles = !activeSrc && mosaic && mosaic.length >= 4 ? mosaic.slice(0, 4) : null

  return (
    <div
      className={[s.art, className].filter(Boolean).join(' ')}
      style={{ ...style, ['--size' as string]: dim, ...(rad ? { ['--radius' as string]: rad } : null) }}
    >
      {behind && (
        <img key={behind} className={s.behind} src={resolveArtworkSrc(behind, routing)} data-loaded alt="" aria-hidden="true" referrerPolicy="no-referrer" />
      )}
      {activeSrc ? (
        <img
          key={crossfade ? activeSrc : 'main'}
          src={activeSrc}
          alt={alt}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          draggable={false}
          data-loaded={loaded === activeSrc || undefined}
          onLoad={(event) => {
            if (crossfade && loaded && activeSrc !== loaded) {
              const fades = getComputedStyle(event.currentTarget).transitionDuration !== '0s'
              setPrevious(fades ? loaded : null)
            }
            setLoaded(activeSrc)
          }}
          onTransitionEnd={crossfade ? () => setPrevious(null) : undefined}
          onError={() =>
            setFailed((prev) => {
              if (prev[activeSrc]) return prev
              const keys = Object.keys(prev)
              return keys.length >= 6 ? { [activeSrc]: true } : { ...prev, [activeSrc]: true }
            })
          }
        />
      ) : tiles ? (
        <div className={s.artMosaic}>
          {tiles.map((t, idx) => (
            <img key={`${t}-${idx}`} src={resolveArtworkSrc(t, routing)} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" draggable={false} />
          ))}
        </div>
      ) : (
        <div
          className={s.artFallback}
          data-sleeve={size === '100%' || (typeof size === 'number' && size >= 80) || undefined}
          style={{ background: fallbackGradient(seed || alt), ['--art-angle' as string]: `${hash(seed || alt) % 180}deg` }}
        >
          <IconNote />
        </div>
      )}
    </div>
  )
}
