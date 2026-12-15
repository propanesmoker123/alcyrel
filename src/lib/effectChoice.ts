import { useEffect, useState } from 'react'

export type Concrete<T> = Exclude<T, 'auto' | 'off'>

/** Nothing outside the manual palette is eligible, including the current auto pick. */
export function chooseEffect<T extends string>(styles: readonly T[], current: string, random = Math.random) {
  const pool = styles.filter((s): s is Concrete<T> => s !== 'off' && s !== 'auto' && s !== current)
  return pool.length ? pool[Math.floor(random() * pool.length)] : undefined
}

/** A die roll in automatic mode applies only to this song. Never persist it as a manual choice. */
export function useSongRoll<T extends string>(song: string | undefined, automatic: boolean) {
  const [roll, setRoll] = useState<{ song: string; value: T }>()
  useEffect(() => {
    if (!automatic || roll && song !== roll.song) setRoll(undefined)
  }, [song, automatic, roll])
  return [automatic && roll?.song === song ? roll?.value : undefined,
    (value?: T) => setRoll(song && value ? { song, value } : undefined)] as const
}
