import { useInfiniteQuery, type QueryKey } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Page } from '../vk/api'

export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

export interface AllPagesOptions {
  enabled?: boolean
  staleTime?: number
  refetchOnMount?: boolean | 'always'
  refetchOnWindowFocus?: boolean
}

/** Loads every page of an offset-paginated VK list in the background, exposing the merged items. */
export function useAllPages<T>(
  queryKey: QueryKey,
  fetchPage: (offset: number) => Promise<Page<T>>,
  enabledOrOpts: boolean | AllPagesOptions = true,
) {
  const opts: AllPagesOptions = typeof enabledOrOpts === 'boolean' ? { enabled: enabledOrOpts } : enabledOrOpts
  const enabled = opts.enabled ?? true
  const q = useInfiniteQuery({
    queryKey,
    enabled,
    staleTime: opts.staleTime,
    refetchOnMount: opts.refetchOnMount,
    refetchOnWindowFocus: opts.refetchOnWindowFocus,
    initialPageParam: 0,
    queryFn: ({ pageParam }) => fetchPage(pageParam),
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((n, p) => n + p.items.length, 0)
      return last.items.length > 0 && loaded < last.count ? loaded : undefined
    },
  })
  const { hasNextPage, isFetchingNextPage, fetchNextPage, isError } = q
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && !isError) void fetchNextPage()
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, isError, q.data])
  const items = useMemo(() => {
    const flat = q.data?.pages.flatMap((p) => p.items) ?? []
    if (flat.length <= 1) return flat
    // Guard against offset shift duplicates when tracks are added on another device mid-pagination.
    const seen = new Set<string>()
    const out: T[] = []
    for (const item of flat) {
      const key = item && typeof item === 'object' && 'key' in item && typeof (item as { key: unknown }).key === 'string'
        ? (item as { key: string }).key
        : null
      if (key !== null) {
        if (seen.has(key)) continue
        seen.add(key)
      }
      out.push(item)
    }
    return out
  }, [q.data])
  const total = q.data?.pages[0]?.count ?? 0
  return { ...q, items, total }
}

/**
 * Triggers a throttled refetch whenever the desktop window regains focus or becomes visible.
 * TanStack Query v5 only listens to `visibilitychange`, which does not fire when clicking back
 * into an un-minimized WebView2 desktop window after adding tracks on a phone.
 */
export function useRefetchOnFocus(refetch: () => void, enabled = true, minIntervalMs = 15_000) {
  const refetchRef = useRef(refetch)
  refetchRef.current = refetch
  const lastRef = useRef(0)

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return
    const trigger = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      const now = Date.now()
      if (now - lastRef.current < minIntervalMs) return
      lastRef.current = now
      refetchRef.current()
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') trigger()
    }
    window.addEventListener('focus', trigger)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('focus', trigger)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [enabled, minIntervalMs])
}
