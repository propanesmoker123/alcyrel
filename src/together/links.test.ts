import { afterEach, describe, expect, test, vi } from 'vitest'
import { forgetLink, loadLinks, saveLink } from './links'
import { seal, unseal } from './seal'

const topic = '01'.repeat(32)
const makeKey = (length = 256, extractable = false, usages: KeyUsage[] = ['encrypt', 'decrypt']) =>
  crypto.subtle.generateKey({ name: 'AES-GCM', length }, extractable, usages)

// Node lacks IndexedDB. Drive only the transaction events, using real structured clones for the keys.
function storage(rows: unknown[] = []) {
  const getAll = vi.fn((_me: number) => ({ result: structuredClone(rows) }))
  const put = vi.fn((_row: Record<string, unknown>) => ({ result: undefined }))
  const remove = vi.fn((_id: number[]) => ({ result: undefined }))
  const store = { index: () => ({ getAll }), put, delete: remove }
  const tx = { objectStore: () => store, oncomplete: vi.fn(), onabort: vi.fn(), error: new Error('aborted') }
  const db = { transaction: () => tx, close: vi.fn() }
  const open = { result: db, onsuccess: vi.fn(), onblocked: vi.fn() }
  vi.stubGlobal('indexedDB', { open: () => open })
  return { getAll, put, remove, tx, db, open }
}

afterEach(() => vi.unstubAllGlobals())

describe('remembered VK friends', () => {
  test('saves only the scoped link and loads a non-extractable, usable copy', async () => {
    const key = await makeKey()
    const link = { topic, key, name: 'unused' }
    const write = storage()
    const saved = saveLink(12, 34, link)
    write.open.onsuccess()
    write.tx.oncomplete()
    await saved
    const row = structuredClone(write.put.mock.calls[0]![0])
    expect(Object.keys(row).sort()).toEqual(['friend', 'key', 'me', 'topic'])
    expect(row).toMatchObject({ me: 12, friend: 34, topic })
    expect(write.db.close).toHaveBeenCalledOnce()

    const read = storage([null, { ...row, me: 35 }, { ...row, friend: 12 }, { ...row, friend: -1 },
      { ...row, friend: 15, key: {} }, { ...row, friend: 22, topic: 'broken' }, row])
    const result = loadLinks(12)
    read.open.onsuccess()
    read.tx.oncomplete()
    const links = await result
    expect(read.getAll).toHaveBeenCalledWith(12)
    expect([...links.keys()]).toEqual([34])
    const restored = links.get(34)!
    expect(restored.key.extractable).toBe(false)
    expect(await unseal(restored.key, await seal(key, { ok: true }))).toEqual({ ok: true })
  })

  test('rejects invalid accounts, self-links, malformed topics and unsafe keys before opening storage', async () => {
    const key = await makeKey()
    for (const id of [0, -1, 0.1, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(loadLinks(id)).rejects.toThrow(TypeError)
      await expect(saveLink(1, id, { topic, key })).rejects.toThrow(TypeError)
      await expect(forgetLink(id, 1)).rejects.toThrow(TypeError)
    }
    await expect(saveLink(1, 1, { topic, key })).rejects.toThrow(TypeError)
    await expect(saveLink(1, 2, { topic: 'X'.repeat(64), key })).rejects.toThrow(TypeError)
    for (const bad of [await makeKey(128), await makeKey(256, true), await makeKey(256, false, ['decrypt'])]) {
      await expect(saveLink(1, 2, { topic, key: bad })).rejects.toThrow(TypeError)
    }
  })

  test('deletes only the requested pair and surfaces an aborted transaction', async () => {
    const { open, remove, tx, db } = storage()
    const result = forgetLink(9, 17)
    open.onsuccess()
    expect(remove).toHaveBeenCalledWith([9, 17])
    tx.onabort()
    await expect(result).rejects.toThrow('aborted')
    expect(db.close).toHaveBeenCalledOnce()
  })

  test('a late open after failure cannot overwrite the next pairing', async () => {
    const { open, put, db } = storage()
    const saved = saveLink(1, 2, { topic, key: await makeKey() })
    open.onblocked()
    await expect(saved).rejects.toThrow('blocked')
    open.onsuccess()
    expect(put).not.toHaveBeenCalled()
    expect(db.close).toHaveBeenCalledOnce()
  })
})
