/** Only imported in the dedicated, backend-free Windows documentation build.
 * Drive the real stores and screens. No DOM replacement or screenshot overlays. */
import { useSettings } from '../lib/settings'
import { isNativeWindow, isTauri } from '../lib/tauri'
import { writeCachedLyrics } from '../lyrics/cache'
import { useEqualizer } from '../player/equalizer'
import { usePlayer } from '../player/store'
import { playlistRaw, selectionsRaw, systemPlaylistRaw, userRaw } from '../sc/fixtures'
import { showcaseCover } from '../vk/showcaseCover'
import * as vk from '../vk/api'
import { useRouter } from './router'
import { useService } from './service'
import { useUi } from './ui'

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function capture(scene: string) {
  await document.fonts.ready
  await pause(1550)
  if (!usePlayer.getState().isPlaying) throw new Error('Playback stopped')
  document.title = 'Alcyrel:' + scene
  await pause(950)
}

/** Populate just the in-memory catalogue used by the mock data provider. */
function localShelves() {
  const set = (name: string, i: number, cover: number, artist: string) => ({
    ...playlistRaw, id: 9200 + i, title: name, artwork_url: showcaseCover(cover),
    user: { ...userRaw, id: 800 + i, username: artist, avatar_url: null },
  })
  const playlists = [
    set('night drive', 1, 0, 'night owl'), set('copper lines', 2, 19, 'half tone'),
    set('loop no. 7', 3, 23, 'slow lane'), set('lucid', 4, 6, 'white tail'),
    set('afterglow', 5, 9, 'silica'), set('distant shore', 6, 14, 'tidal'),
    set('06:24', 7, 16, 'eastern time'), set('phase shift', 8, 21, 'duplex'),
    set('early light', 9, 15, 'syrup'), set('still life', 10, 12, 'six AM'),
  ]
  selectionsRaw.splice(0, selectionsRaw.length,
    { title: 'Для вас', items: { collection: [{ ...systemPlaylistRaw, artwork_url: showcaseCover(3) }] } },
    { title: 'Ночная подборка', items: { collection: playlists.slice(0, 5) } },
    { title: 'Независимая сцена', items: { collection: playlists.slice(5) } },
  )
}

export async function runShowcase() {
  if (!isNativeWindow() || isTauri()) throw new Error('Expected the isolated Windows build')
  localShelves()
  useSettings.getState().updateLyrics({ particles: true, particleStyle: 'petals', particleLevel: 'bright', karaokeStyle: 'silk' })
  useSettings.getState().update({ queueEffect: 'aurora' })
  const { items } = await vk.getTracks(vk.getMeId(), 0, 30)
  const track = items[4]
  if (!track.url?.startsWith('blob:')) throw new Error('Local audio required')
  const lines = [
    'Город прячет огни', 'За оконным стеклом', 'Слышишь, как дышит река?',
    'Вдоль пустого причала', 'Тихо стелется туман', 'И на кончиках пальцев',
    'Остаётся тепло', 'Пока спят фонари', 'В первый утренний свет', 'Отпускаем корабли',
  ].map((text, i) => {
    const begin = i * 4000
    const parts = text.split(' ')
    const at = (n: number) => begin + Math.round(n * 4000 / parts.length)
    return { text, begin, end: begin + 4000, words: parts.map((word, n) => ({ text: word, begin: at(n), end: at(n + 1) })) }
  })
  writeCachedLyrics(track.key, { synced: true, lines }, track)
  usePlayer.setState({ history: items.slice(8, 29).filter((item) => item.playable) })
  usePlayer.getState().playList(items, 4, { shuffle: false })
  for (let i = 0; !usePlayer.getState().isPlaying && i < 40; i++) await pause(100)
  if (!usePlayer.getState().isPlaying) throw new Error('No local playback')
  useUi.getState().openNowPlaying('lyrics')
  await pause(1400)
  usePlayer.getState().seek(16.3)
  await capture('lyrics')
  useUi.getState().setTab('queue')
  await capture('queue')
  useUi.getState().closeNowPlaying()
  await capture('home')
  useService.getState().select('sc')
  await capture('soundcloud')
  useService.getState().select('vk')
  await pause(450)
  useEqualizer.getState().applyPreset('electronic')
  useEqualizer.getState().openPopover()
  await capture('equalizer')
  useEqualizer.getState().closePopover()
  useRouter.getState().push({ name: 'settings' })
  await pause(700)
  const appearance = Array.from(document.querySelectorAll('button')).find((el) => el.textContent?.trim() === 'Оформление')
  if (!appearance) throw new Error('No appearance tab')
  appearance.click()
  await capture('settings')
  document.title = 'Alcyrel:done'
}
