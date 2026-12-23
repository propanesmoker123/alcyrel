import { isTauri } from './tauri'

type StoreLike = { get<T>(key: string): Promise<T | undefined>; set(key: string, value: unknown): Promise<void>; save(): Promise<void> }

const stores = new Map<string, Promise<StoreLike>>()

function store(name: string): Promise<StoreLike> {
  let s = stores.get(name)
  if (!s) {
    s = import('@tauri-apps/plugin-store')
      .then((m) => m.load(`${name}.json`, { autoSave: false, defaults: {} }) as Promise<StoreLike>)
      .catch((err) => {
        if (stores.get(name) === s) stores.delete(name)
        throw err
      })
    stores.set(name, s)
  }
  return s
}

/** Explicit user edits must surface storage errors instead of replacing an unreadable file. */
export async function readJSON<T>(name: string): Promise<T | null> {
  if (isTauri()) return (await (await store(name)).get<T>('data')) ?? null
  const raw = localStorage.getItem(`nocturne:${name}`)
  return raw ? (JSON.parse(raw) as T) : null
}

export async function loadJSON<T>(name: string): Promise<T | null> {
  try {
    return await readJSON<T>(name)
  } catch {
    return null
  }
}

const writeQueues = new Map<string, Promise<void>>()

export async function writeJSON(name: string, data: unknown): Promise<void> {
  if (!isTauri()) {
    localStorage.setItem(`nocturne:${name}`, JSON.stringify(data))
    return
  }
  const prev = writeQueues.get(name) ?? Promise.resolve()
  const next = prev.catch(() => {}).then(async () => {
    const s = await store(name)
    await s.set('data', data)
    await s.save()
  })
  writeQueues.set(name, next)
  try {
    await next
  } finally {
    if (writeQueues.get(name) === next) writeQueues.delete(name)
  }
}

export async function saveJSON(name: string, data: unknown): Promise<void> {
  try {
    await writeJSON(name, data)
  } catch {
    // persistence is best effort; playback never depends on it
  }
}

const beforeUnloadHooks = new Set<() => void>()
const activeFlushers = new Set<() => void>()
let unloadRegistered = false

export function registerBeforeUnload(fn: () => void): () => void {
  beforeUnloadHooks.add(fn)
  ensureUnloadFlush()
  return () => {
    beforeUnloadHooks.delete(fn)
  }
}

export function flushAllSync(): void {
  for (const hook of beforeUnloadHooks) {
    try { hook() } catch {}
  }
  for (const fn of activeFlushers) {
    try { fn() } catch {}
  }
}

/** Flushes all pending debounced savers and awaits every serialized disk write. */
export async function flushAllPersisted(): Promise<void> {
  flushAllSync()
  await Promise.allSettled([...writeQueues.values()])
}

function ensureUnloadFlush() {
  if (unloadRegistered || typeof window === 'undefined') return
  unloadRegistered = true
  window.addEventListener('pagehide', flushAllSync)
  window.addEventListener('beforeunload', flushAllSync)
}

/** Debounced saver: coalesces bursts of writes into one, flushing on page unload. */
export function debouncedSaver(name: string, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending: unknown
  let hasPending = false
  const flush = () => {
    clearTimeout(timer)
    timer = undefined
    if (!hasPending) return
    const data = pending
    pending = undefined
    hasPending = false
    void saveJSON(name, data)
  }
  activeFlushers.add(flush)
  ensureUnloadFlush()
  return {
    save(data: unknown) {
      pending = data
      hasPending = true
      clearTimeout(timer)
      timer = setTimeout(flush, ms)
    },
    flush,
  }
}
