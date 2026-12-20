import { useEffect, useState, type CSSProperties } from 'react'
import { artworkAccent, toCss } from '../lib/color'
import { usePlayer } from '../player/store'
import { useSpotify } from '../spotify/runtime'

/** Update prompts follow the playing artwork, even with a fixed app accent. */
export function useReleaseTheme(enabled: boolean) {
  const spotifyCover = useSpotify((s) =>
    enabled && s.owner && s.track ? s.track.coverLarge || s.track.cover || '' : undefined)
  const cover = usePlayer((p) => {
    if (!enabled || spotifyCover !== undefined) return spotifyCover
    const art = p.current?.cover
    return art?.m || art?.l || art?.s
  })
  const [sample, setSample] = useState<{ cover: string; color: string } | null>(null)

  useEffect(() => {
    if (!cover) return
    let active = true
    // Shared with the player and wallpaper. A late decode must not tint the next track.
    void artworkAccent(cover).then((rgb) => {
      if (active) setSample(rgb ? { cover, color: toCss(rgb) } : null)
    })
    return () => { active = false }
  }, [cover])

  if (!enabled) return {}
  const color = sample && sample.cover === cover ? sample.color : undefined
  return { 'data-release-theme': true, style: { '--release-tint': color } as CSSProperties }
}
