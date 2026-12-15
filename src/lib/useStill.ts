import { useSyncExternalStore } from 'react'
import { useSettings } from './settings'

const media = typeof window === 'undefined' ? null : window.matchMedia?.('(prefers-reduced-motion: reduce)')
const snapshot = () => media?.matches ?? false
const subscribe = (notify: () => void) => {
  media?.addEventListener('change', notify)
  return () => media?.removeEventListener('change', notify)
}

/** A long-lived player should respect Windows motion changes without requiring a restart. */
export function useStill() {
  const lowPower = useSettings(st => st.lowPower)
  const reduced = useSyncExternalStore(subscribe, snapshot, () => true)
  return lowPower || reduced
}
