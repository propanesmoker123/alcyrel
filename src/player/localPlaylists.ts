import { create } from 'zustand'
import { readJSON, writeJSON } from '../lib/persist'
import type { Track } from '../vk/models'
import { packTracks, type SavedTracks, isValidSavedTrack } from './savedQueue'
import { editedPlaylist } from './playlistEdits'

export interface LocalPlaylist extends SavedTracks {
  id: string
  title: string
  createdAt: number
}

const file = 'local-playlists'
export const useLocalPlaylists = create<{ lists: LocalPlaylist[] | null; error: boolean }>(() => ({ lists: null, error: false }))

let loading: Promise<LocalPlaylist[]> | undefined
export function loadLocalPlaylists(): Promise<LocalPlaylist[]> {
  const { lists } = useLocalPlaylists.getState()
  if (lists) return Promise.resolve(lists)
  if (loading) return loading
  useLocalPlaylists.setState({ error: false })
  loading = readJSON<LocalPlaylist[]>(file).then((value) => {
    const data = value ?? []
    if (!Array.isArray(data) || !data.every((p) => p && typeof p.id === 'string' && typeof p.title === 'string' &&
        Array.isArray(p.tracks) && p.tracks.every(isValidSavedTrack))) {
      throw new Error('Не удалось прочитать плейлисты')
    }
    useLocalPlaylists.setState({ lists: data })
    return data
  }).catch((e) => {
    useLocalPlaylists.setState({ error: true })
    throw e
  }).finally(() => { loading = undefined })
  return loading
}

// A second edit can arrive while a sheet is closing and the first save is still running.
let pending = Promise.resolve()
function edit(apply: (lists: LocalPlaylist[]) => LocalPlaylist[]) {
  const operation = pending.then(async () => {
    const lists = apply(await loadLocalPlaylists())
    await writeJSON(file, lists)
    useLocalPlaylists.setState({ lists })
  })
  pending = operation.catch(() => {})
  return operation
}

export async function savePlaylist(title: string, tracks: Track[]) {
  if (!title.trim() || !tracks.length) throw new Error('Укажите название и добавьте треки')
  // Resolve a fresh stream on playback. Spotify URIs are stable catalog identifiers.
  const snapshot = tracks.map(({ url, ...t }) => url?.startsWith('spotify:track:') ? { ...t, url } : { ...t, urlFetchedAt: 0 })
  const playlist = { id: crypto.randomUUID(), createdAt: Date.now(), title: title.trim(), ...packTracks(snapshot) }
  await edit((lists) => [playlist, ...lists])
  return playlist
}

export class PlaylistChanged extends Error {
  constructor() { super('Подборка уже изменилась. Откройте её заново.') }
}

/** Commit only the open snapshot. Never revive a removed list or overwrite a
 * later in-memory edit queued while the editor was open. */
export function revisePlaylist(base: LocalPlaylist, title: string, order: readonly number[]) {
  const sequence = order.slice()
  return edit(lists => {
    const targets = lists.filter(p => p.id === base.id)
    if (targets.length !== 1 || targets[0] !== base) {
      throw new PlaylistChanged()
    }
    const updated = editedPlaylist(base, title, sequence)
    return lists.map(p => p === base ? updated : p)
  })
}

export function removePlaylist(id: string) {
  return edit((lists) => lists.filter((p) => p.id !== id))
}
