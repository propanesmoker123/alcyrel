import { beforeEach, describe, expect, it, vi } from 'vitest'
import { writeJSON } from '../lib/persist'
import type { Track } from '../vk/models'
import { PlaylistChanged, removePlaylist, revisePlaylist, useLocalPlaylists, type LocalPlaylist } from './localPlaylists'
import { changeSequence, editedPlaylist, hasSequenceChanged, startSequence, type SequenceAction } from './playlistEdits'
import { packTracks, unpackTracks } from './savedQueue'

vi.mock('../lib/persist', () => ({ readJSON: vi.fn(), writeJSON: vi.fn() }))

const track = (id: number, title: string) => ({
  id, key: 'demo.' + id, title, artist: 'Луна', cover: { s: 's' + id, m: 'm' + id, l: 'l' + id },
}) as Track
const one = track(1, 'Звёзды'), two = track(2, 'Письма'), three = track(3, 'Туман')
const original = [one, two, { ...one, subtitle: 'Live' }, three, two]
const base: LocalPlaylist = { id: 'list-1', title: 'Путь', createdAt: 123456789, ...packTracks(original) }
const extra: LocalPlaylist = { ...base, id: 'list-2' }
const step = (from: number, to: number) => ({ type: 'move', from, to }) as const

describe('playlist editor order', () => {
  it('uses the original position, not title or track identity', () => {
    const start = startSequence(5)
    let draft = changeSequence(start, step(2, 0))
    expect(draft.order).toEqual([2, 0, 1, 3, 4])
    expect(draft.focus).toBe(0)
    draft = changeSequence(draft, { type: 'remove', from: 1 })
    expect(draft.order).toEqual([2, 1, 3, 4])
    expect(draft.focus).toBe(1)
    draft = changeSequence(draft, { type: 'remove', from: 3 })
    expect(draft.focus).toBe(2)
    expect(draft.order).toEqual([2, 1, 3])
    expect(start.order).toEqual([0, 1, 2, 3, 4])
    expect(hasSequenceChanged(start.order, 5)).toBe(false)
    expect(hasSequenceChanged(draft.order, 5)).toBe(true)
  })
  it('can undo and redo a mixed sequence, clearing the redo branch after a new operation', () => {
    const actions: SequenceAction[] = [step(3, 1), { type: 'remove', from: 0 }, step(2, 0), { type: 'remove', from: 3 }]
    const end = actions.reduce(changeSequence, startSequence(5))
    expect(end.order).toEqual([2, 3, 1])
    const again = actions.reduce(s => changeSequence(s, { type: 'undo' }), end)
    expect(again.order).toEqual([0, 1, 2, 3, 4])
    expect(again.past).toHaveLength(0)
    expect(again.future).toHaveLength(4)
    expect(actions.reduce(s => changeSequence(s, { type: 'redo' }), again).order).toEqual(end.order)
    const changed = changeSequence(again, step(1, 2))
    expect(changed.future).toHaveLength(0)
    expect(changeSequence(changed, { type: 'redo' })).toBe(changed)
  })
  it('keeps only bounded change records and never stores a playlist per step', () => {
    let draft = startSequence(300)
    for (let i = 0; i < 145; i++) draft = changeSequence(draft, step(0, 299))
    expect(draft.past).toHaveLength(100)
    for (let i = 0; i < 145; i++) draft = changeSequence(draft, { type: 'undo' })
    expect(draft.future).toHaveLength(100)
    expect(draft.order[0]).toBe(45)
    expect(draft.past).toHaveLength(0)
  })
  it('rejects invalid indices, no-op moves, and removing the final track', () => {
    const d = startSequence(3)
    const actions: SequenceAction[] = [step(-1, 1), step(1, 3), step(0, 0), step(NaN, 1), step(1, 1.1),
      { type: 'remove', from: -1 }, { type: 'remove', from: 3 }, { type: 'undo' }, { type: 'redo' }]
    for (const action of actions) expect(changeSequence(d, action)).toBe(d)
    const one = startSequence(1)
    expect(changeSequence(one, { type: 'remove', from: 0 })).toBe(one)
  })
  it('round-trips deterministic mixes of moves and removals', () => {
    for (let shift = 0; shift < 80; shift++) {
      const start = startSequence(22)
      let draft = start
      for (let i = 0; i < 77; i++) {
        const size = draft.order.length
        const from = (19 * i + shift) % size
        draft = changeSequence(draft, (i + shift) % 7 === 0 ? { type: 'remove', from } : step(from, (i * 3 + shift) % size))
      }
      const result = draft.order
      expect(new Set(result).size).toBe(result.length)
      while (draft.past.length) draft = changeSequence(draft, { type: 'undo' })
      expect(draft.order).toEqual(start.order)
      while (draft.future.length) draft = changeSequence(draft, { type: 'redo' })
      expect(draft.order).toEqual(result)
    }
  })
})

describe('packed local playlist', () => {
  it('renames without changing cover indices, date or track objects', () => {
    const updated = editedPlaylist(base, '  Июнь  ', [0, 1, 2, 3, 4])
    expect(updated.title).toBe('Июнь')
    expect(updated.tracks).toBe(base.tracks)
    expect(updated.artwork).toBe(base.artwork)
    expect(updated.createdAt).toBe(base.createdAt)
    expect(updated.id).toBe(base.id)
    expect(base.title).toBe('Путь')
  })
  it('preserves duplicate editions and only retains artwork referenced after removals', () => {
    const updated = editedPlaylist(base, 'Ночь', [3, 2, 0])
    expect(updated.artwork).toEqual([three.cover, one.cover])
    expect(unpackTracks(updated)).toEqual([three, original[2], one])
    expect(unpackTracks(base)).toEqual(original)
    expect(base.artwork).toHaveLength(3)
  })
  it('retains older inline covers and does not reinterpret unknown index values', () => {
    const older = { ...base, tracks: [one, { ...two, artworkIndex: 99 }, three] }
    const updated = editedPlaylist(older, 'Ночь', [1, 0])
    expect(updated.artwork).toBe(older.artwork)
    expect(updated.tracks[0]).toBe(older.tracks[1])
    expect(unpackTracks(updated)[1].cover).toBe(one.cover)
    const noTable = { id: 'old', title: 'Волны', createdAt: 12, tracks: original }
    expect(unpackTracks(editedPlaylist(noTable, 'Ночь', [3, 1]))).toEqual([three, two])
  })
  it('will not accept a missing title, empty result, holes, repeated or unknown source indices', () => {
    expect(() => editedPlaylist(base, '  ', [0])).toThrow()
    for (const invalid of [[], [0, 0], [1, -1], [2, 5], [0.2], [NaN], Array<number>(3)]) {
      expect(() => editedPlaylist(base, base.title, invalid)).toThrow()
    }
  })
})

describe('explicit saves stay on their original in-memory revision', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    useLocalPlaylists.setState({ lists: [base, extra], error: false })
  })
  it('does not publish the edited state before the write succeeds and can retry a rejected write', async () => {
    vi.mocked(writeJSON).mockRejectedValueOnce(new Error('test'))
    await expect(revisePlaylist(base, 'Утро', [3, 0])).rejects.toThrow('test')
    expect(useLocalPlaylists.getState().lists?.[0]).toBe(base)
    let done!: () => void
    vi.mocked(writeJSON).mockImplementationOnce(() => new Promise<void>(resolve => { done = resolve }))
    const order = [3, 0]
    const pending = revisePlaylist(base, 'Утро', order)
    order.reverse()
    await vi.waitFor(() => expect(writeJSON).toHaveBeenCalledTimes(2))
    expect(useLocalPlaylists.getState().lists?.[0]).toBe(base)
    done()
    await pending
    const saved = useLocalPlaylists.getState().lists!
    expect(unpackTracks(saved[0])).toEqual([three, one])
    expect(saved[0].title).toBe('Утро')
    expect(saved[1]).toBe(extra)
    expect(writeJSON).toHaveBeenLastCalledWith('local-playlists', saved)
  })
  it('does not overwrite a later save or revive a deleted list', async () => {
    const results = await Promise.allSettled([revisePlaylist(base, 'Первый', [0]), revisePlaylist(base, 'Второй', [1])])
    expect(results[0].status).toBe('fulfilled')
    expect(results[1]).toMatchObject({ status: 'rejected', reason: expect.any(PlaylistChanged) })
    expect(writeJSON).toHaveBeenCalledTimes(1)
    expect(useLocalPlaylists.getState().lists?.[0].title).toBe('Первый')
    await removePlaylist(extra.id)
    await expect(revisePlaylist(extra, 'Снова', [1])).rejects.toBeInstanceOf(PlaylistChanged)
    expect(useLocalPlaylists.getState().lists).toHaveLength(1)
    expect(writeJSON).toHaveBeenCalledTimes(2)
  })
  it('rejects ambiguous duplicate ids rather than replacing multiple lists', async () => {
    useLocalPlaylists.setState({ lists: [base, { ...base }] })
    await expect(revisePlaylist(base, 'Волны', [1])).rejects.toBeInstanceOf(PlaylistChanged)
    expect(writeJSON).not.toHaveBeenCalled()
  })
})
