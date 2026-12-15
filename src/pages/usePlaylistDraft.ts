import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { queueFindPlan } from '../app/queueNavigation'
import { useFindResults } from '../components/PanelFind'
import type { LocalPlaylist } from '../player/localPlaylists'
import { changeSequence, hasSequenceChanged, startSequence, type SequenceAction } from '../player/playlistEdits'
import { songCaption } from '../player/shelf'

const perPage = 6

/** The editor always starts with the whole list, never a filtered view. No
 * playback actions or writes are performed here, including during dragging. */
export function usePlaylistDraft(list: LocalPlaylist) {
  const [name, setName] = useState(list.title)
  const [state, setState] = useState(() => startSequence(list.tracks.length))
  const [cursor, setCursor] = useState(0)
  const [query, setQuery] = useState('')
  const [notice, setNotice] = useState('')
  const [focus, requestFocus] = useState<{ index: number } | null>(null)
  const body = useRef<HTMLDivElement>(null)
  const { order } = state
  const length = order.length
  const changed = useMemo(() => hasSequenceChanged(order, list.tracks.length), [list, order])
  const dirty = name.trim() !== list.title.trim() || changed
  const cache = useMemo(() => new WeakMap<object, string>(), [])
  const plan = useMemo(() => queueFindPlan({ items: list.tracks, order }, query, cache), [list, order, query, cache])
  const find = useFindResults(plan, cursor)
  const selected = find.selected ?? cursor
  const start = Math.floor(selected / perPage) * perPage
  const end = Math.min(start + perPage, length)
  const removed = list.tracks.length - length

  useLayoutEffect(() => {
    if (!focus) return
    const row = body.current?.querySelector<HTMLButtonElement>('[data-song-at="' + focus.index + '"]')
    row?.focus({ preventScroll: true })
    row?.closest('[data-order-row]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [focus])
  useLayoutEffect(() => {
    if (find.selected === null) return
    const hit = body.current?.querySelector<HTMLElement>('[data-song-at="' + find.selected + '"]')
    hit?.closest('[data-order-row]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [find.selected])

  function go(index: number, moveFocus = true) {
    setQuery('')
    setCursor(index)
    if (moveFocus) requestFocus({ index })
  }
  function page(delta: number) {
    const next = start + perPage * delta
    if (next < 0 || next >= length) return
    go(next, false)
    body.current?.scrollTo({ top: 0 })
  }
  function apply(action: SequenceAction) {
    const next = changeSequence(state, action)
    if (next === state) return
    setState(next)
    go(next.focus)
    const song = action.type === 'remove' ? list.tracks[order[action.from]] : list.tracks[next.order[next.focus]]
    const event = action.type === 'remove' ? 'Убран трек' : action.type === 'undo' ? 'Изменение отменено' :
      action.type === 'redo' ? 'Изменение возвращено' : 'Новая позиция: ' + (next.focus + 1)
    setNotice(event + '. ' + songCaption(song))
  }
  function move(from: number, to: number) {
    apply({ type: 'move', from, to })
  }
  function navigate(key: string, from: number, rearrange: boolean) {
    const delta = key === 'PageDown' ? perPage : key === 'PageUp' ? -perPage :
      key === 'ArrowUp' ? -1 : key === 'ArrowDown' ? 1 :
      key === 'Home' ? -length : key === 'End' ? length : null
    if (delta === null) return false
    const to = Math.max(0, Math.min(length - 1, from + delta))
    if (rearrange) move(from, to)
    else go(to)
    return true
  }
  return {
    list, state, body, name, setName, order, length, start, end, selected, removed, windowRows: Math.min(perPage, length),
    find, query, setQuery, changed, dirty, notice, apply, go, page, move, navigate,
  }
}

export type PlaylistDraft = ReturnType<typeof usePlaylistDraft>
