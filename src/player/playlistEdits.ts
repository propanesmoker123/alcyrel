import type { LocalPlaylist } from './localPlaylists'

type Move = { type: 'move'; from: number; to: number }
type Remove = { type: 'remove'; from: number }
type Change = Move | (Remove & { item: number })
export type SequenceAction = Move | Remove | { type: 'undo' | 'redo' }
export interface Sequence {
  /** Indices into the base snapshot. Two occurrences of the same key are independent. */
  order: number[]
  past: Change[]
  future: Change[]
  focus: number
}

const valid = (i: number, length: number) => Number.isSafeInteger(i) && i >= 0 && i < length
const historyLimit = 100
export const startSequence = (length: number): Sequence => ({
  order: Array.from({ length }, (_, i) => i), past: [], future: [], focus: 0,
})

export function hasSequenceChanged(order: readonly number[], length: number) {
  return order.length !== length || order.some((source, i) => source !== i)
}

export function changeSequence(state: Sequence, action: SequenceAction): Sequence {
  const size = state.order.length
  const undo = action.type === 'undo'
  const redo = action.type === 'redo'
  let step: Change
  if (action.type === 'move') {
    if (!valid(action.from, size) || !valid(action.to, size) || action.from === action.to) return state
    step = action
  } else if (action.type === 'remove') {
    if (size <= 1 || !valid(action.from, size)) return state
    step = { ...action, item: state.order[action.from] }
  } else {
    const recorded = (undo ? state.past : state.future).at(-1)
    if (!recorded) return state
    step = recorded
  }
  const order = state.order.slice()
  let focus = step.from
  if (step.type === 'move') {
    const from = undo ? step.to : step.from
    focus = undo ? step.from : step.to
    const [item] = order.splice(from, 1)
    order.splice(focus, 0, item)
  } else if (undo) order.splice(step.from, 0, step.item)
  else {
    order.splice(step.from, 1)
    focus = Math.min(step.from, order.length - 1)
  }
  return {
    order, focus,
    past: undo ? state.past.slice(0, -1) : [...state.past, step].slice(-historyLimit),
    future: undo ? [...state.future, step] : redo ? state.future.slice(0, -1) : [],
  }
}

/** Keep all original fields and track occurrences. Only compact the artwork
 * table after removals, and never reinterpret an unknown legacy index. */
export function editedPlaylist(base: LocalPlaylist, name: string, order: readonly number[]): LocalPlaylist {
  const title = name.trim()
  if (!title) throw new Error('Укажите название плейлиста.')
  if (!order.length) throw new Error('Оставьте хотя бы один трек.')
  const used = new Set<number>()
  for (const index of order) {
    if (!valid(index, base.tracks.length) || used.has(index)) throw new Error('Некорректный порядок треков.')
    used.add(index)
  }
  if (!hasSequenceChanged(order, base.tracks.length)) return { ...base, title }
  const tracks = order.map(i => base.tracks[i])
  const covers = base.artwork
  if (order.length === base.tracks.length || !Array.isArray(covers) ||
      !tracks.every(t => t.artworkIndex === undefined || valid(t.artworkIndex, covers.length))) {
    return { ...base, title, tracks }
  }
  const artwork: typeof covers = []
  const remap = new Map<number, number>()
  const compact = tracks.map(track => {
    const index = track.artworkIndex
    if (index === undefined) return track
    let next = remap.get(index)
    if (next === undefined) {
      next = artwork.push(covers[index]) - 1
      remap.set(index, next)
    }
    return { ...track, artworkIndex: next }
  })
  return { ...base, title, tracks: compact, artwork }
}
