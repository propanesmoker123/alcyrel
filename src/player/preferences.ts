import { useSettings } from '../lib/settings'
import { serviceOf } from '../vk/models'
import { engine } from './engine'
import { usePlayer } from './store'

export function startAudioPreferences() {
  const update = () => {
    const { normalizeVolume, serviceTrim } = useSettings.getState()
    const { current } = usePlayer.getState()
    engine.setNormalization(normalizeVolume)
    engine.setTrimDb(normalizeVolume && current ? serviceTrim[serviceOf(current)] : 0)
  }
  update()
  const offSettings = useSettings.subscribe((s, prev) => {
    if (s.normalizeVolume !== prev.normalizeVolume || s.serviceTrim !== prev.serviceTrim) update()
  })
  const offPlayer = usePlayer.subscribe((s, prev) => {
    if (!s.remoteName && (s.current?.service !== prev.current?.service || !!s.current !== !!prev.current || prev.remoteName)) update()
  })
  return () => { offSettings(); offPlayer() }
}
