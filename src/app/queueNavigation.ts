import { foldForFind, type FindPlan } from '../lib/panelFind'
import type { Track } from '../vk/models'
import { HEADER, ROW, rowTop } from './queuePresentation'

type FindTrack = Pick<Track, 'title' | 'artist' | 'subtitle'>
interface QueueCatalog {
  items: FindTrack[]
  order: number[]
}

/** Match the *playback* order. Searching never filters or changes the queue itself. */
export function queueFindPlan(queue: QueueCatalog | null, query: string, cache = new WeakMap<FindTrack, string>()): FindPlan | null {
  if (!queue || !query.trim()) return null
  const { items, order } = queue
  const number = /^[#№]\s*(\d+)$/.exec(query.trim())
  if (number) {
    const slot = Number(number[1]) - 1
    const valid = slot >= 0 && slot < order.length
    return { start: valid ? slot : 0, end: valid ? slot + 1 : 0, accepts: () => true }
  }
  const normalized = foldForFind(query)
  const words = normalized.split(' ')
  return {
    start: 0,
    end: normalized ? order.length : 0,
    accepts(index) {
      const t = items[order[index]]
      let text = cache.get(t)
      if (text === undefined) {
        // Older local items can be missing a label. Do not index "undefined".
        text = foldForFind([t.title, t.artist, t.subtitle].filter(v => typeof v === 'string').join(' '))
        cache.set(t, text)
      }
      return words.every(w => text.includes(w))
    },
  }
}

export function keyboardTarget(key: string, index: number, count: number, height: number) {
  if (!count) return null
  const page = Math.max(1, Math.floor((height - HEADER) / ROW) - 1)
  switch (key) {
    case 'Home': return 0
    case 'End': return count - 1
    case 'ArrowUp': return Math.max(0, index - 1)
    case 'ArrowDown': return Math.min(count - 1, index + 1)
    case 'PageUp': return Math.max(0, index - page)
    case 'PageDown': return Math.min(count - 1, index + page)
    default: return null
  }
}

/** List coordinates exclude the sticky header. A row is revealed with no
 * movement if already fully visible, including the first and last group. */
export function visibleRowTop(index: number, playing: number, top: number, height: number, center = false) {
  const target = rowTop(index, playing)
  const space = Math.max(0, height - HEADER - ROW)
  const pad = Math.min(7, space / 2)
  if (center) return Math.max(0, target - Math.round(space * 0.4))
  if (target < top + pad) return Math.max(0, target - pad)
  if (target > top + space - pad) return target + pad - space
  return top
}
