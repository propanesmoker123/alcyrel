import type { PairLink } from './pairing'

// IndexedDB clones a CryptoKey directly, retaining its non-extractable flag.
const STORE = 'links'

function validId(id: number): boolean {
  return Number.isSafeInteger(id) && id > 0
}

function validLink(value: unknown): value is PairLink {
  if (!value || typeof value !== 'object') return false
  const { topic, key } = value as Partial<PairLink>
  return typeof topic === 'string' && /^[0-9a-f]{64}$/.test(topic)
    && key instanceof CryptoKey && key.type === 'secret' && !key.extractable
    && key.algorithm.name === 'AES-GCM' && (key.algorithm as AesKeyAlgorithm).length === 256
    && key.usages.includes('encrypt') && key.usages.includes('decrypt')
}

/** Resolve a write only once the transaction commits. Close after the pending transaction drains. */
function transaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('alcyrel-friends', 1)
    let blocked = false
    open.onblocked = () => {
      blocked = true
      reject(new Error('Friend storage is blocked'))
    }
    open.onupgradeneeded = () => {
      const store = open.result.createObjectStore(STORE, { keyPath: ['me', 'friend'] })
      store.createIndex('me', 'me')
    }
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      try {
        if (blocked) return
        const tx = db.transaction(STORE, mode)
        const request = run(tx.objectStore(STORE))
        tx.oncomplete = () => resolve(request.result)
        tx.onabort = () => reject(tx.error ?? new Error('Friend storage transaction aborted'))
      } catch (error) {
        reject(error)
      } finally {
        db.close()
      }
    }
  })
}

export async function loadLinks(me: number): Promise<Map<number, PairLink>> {
  if (!validId(me)) throw new TypeError('Invalid account')
  const rows = await transaction('readonly', (store) => store.index('me').getAll(me))
  const links = new Map<number, PairLink>()
  for (const row of rows) {
    const friend = row?.friend
    if (row?.me !== me || !validId(friend) || friend === me || !validLink(row)) continue
    links.set(friend, { topic: row.topic, key: row.key })
  }
  return links
}

export async function saveLink(me: number, friend: number, link: PairLink): Promise<void> {
  if (!validId(me) || !validId(friend) || me === friend || !validLink(link)) throw new TypeError('Invalid friend link')
  await transaction('readwrite', (store) => store.put({ me, friend, topic: link.topic, key: link.key }))
}

export async function forgetLink(me: number, friend: number): Promise<void> {
  if (!validId(me) || !validId(friend) || me === friend) throw new TypeError('Invalid friend')
  await transaction('readwrite', (store) => store.delete([me, friend]))
}
