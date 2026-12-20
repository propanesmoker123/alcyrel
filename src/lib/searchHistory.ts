import { create } from 'zustand'

const STORAGE_KEY = 'alcyrel:search-history:v1'
export const MAX_SEARCH_HISTORY = 8
const PREFIX_REPLACE_WINDOW_MS = 5_000

export interface SearchHistoryState {
  entries: string[]
  lastRecordedAt: number
  record: (raw: string, now?: number) => void
  remove: (query: string) => void
  clear: () => void
}

function normalizeQuery(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ')
}

function readStored(): string[] {
  if (typeof localStorage === 'undefined') return []
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of parsed) {
      if (typeof item !== 'string') continue
      const clean = normalizeQuery(item)
      if (clean.length < 2 || clean.startsWith('genre:')) continue
      const low = clean.toLowerCase()
      if (seen.has(low)) continue
      seen.add(low)
      out.push(clean)
      if (out.length >= MAX_SEARCH_HISTORY) break
    }
    return out
  } catch {
    return []
  }
}

function writeStored(entries: readonly string[]) {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(entries))
  } catch {
    // Ignore quota/private-mode storage failures.
  }
}

export function filterSearchHistory(entries: readonly string[], query: string): string[] {
  const clean = normalizeQuery(query).toLowerCase()
  if (!clean) return [...entries]
  return entries.filter((entry) => {
    const low = entry.toLowerCase()
    return low !== clean && low.includes(clean)
  })
}

export const useSearchHistory = create<SearchHistoryState>((set, get) => ({
  entries: readStored(),
  lastRecordedAt: 0,
  record(raw, now = Date.now()) {
    const clean = normalizeQuery(raw)
    if (clean.length < 2 || clean.startsWith('genre:')) return
    const low = clean.toLowerCase()
    const { entries, lastRecordedAt } = get()
    const rest = entries.filter((e, index) => {
      const eLow = e.toLowerCase()
      if (eLow === low) return false
      // If user kept typing within 5s after a debounced save, replace the shorter prefix.
      if (index === 0 && now - lastRecordedAt <= PREFIX_REPLACE_WINDOW_MS && low.startsWith(eLow)) {
        return false
      }
      return true
    })
    const next = [clean, ...rest].slice(0, MAX_SEARCH_HISTORY)
    writeStored(next)
    set({ entries: next, lastRecordedAt: now })
  },
  remove(query) {
    const low = normalizeQuery(query).toLowerCase()
    const next = get().entries.filter((e) => e.toLowerCase() !== low)
    writeStored(next)
    set({ entries: next })
  },
  clear() {
    writeStored([])
    set({ entries: [], lastRecordedAt: 0 })
  },
}))
