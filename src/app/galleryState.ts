import { createContext } from 'react'

/** Pause only the visuals behind an opaque full-cover viewer. The player's
 * audio clock, selected tab, lyric search and queue remain mounted. */
export const ArtworkOnly = createContext(false)
