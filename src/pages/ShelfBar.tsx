import { ArrowDownWideNarrow, Search, SearchX, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { EmptyState } from '../components/cards'
import { Button } from '../components/controls'
import { orderTracks, runShelfSearch, runningTime, type ShelfHit, type ShelfRow, type TrackOrder } from '../player/shelf'
import type { Track } from '../vk/models'
import s from './ShelfBar.module.css'

interface SearchState {
  input: React.RefObject<HTMLInputElement | null>
  query: string
  setQuery: (value: string) => void
  clear: () => void
  leave: () => void
  busy: boolean
  term: string
  total: number
  count: number
}

export function useShelfSearch<T extends ShelfRow>(rows: T[]) {
  const input = useRef<HTMLInputElement>(null)
  const previous = useRef<HTMLElement | null>(null)
  const [query, setQuery] = useState('')
  const term = query.trim()
  const cache = useMemo(() => new WeakMap<ShelfRow, string>(), [])
  const [result, setResult] = useState<{ rows: T[]; term: string; hits: ShelfHit[] } | null>(null)
  useEffect(() => {
    if (!term) { setResult(null); return }
    return runShelfSearch(rows, term, hits => setResult({ rows, term, hits }), cache)
  }, [term, rows, cache])

  const hits = term && result?.rows === rows && result.term === term ? result.hits : null
  const busy = Boolean(term && !hits)
  const visible = useMemo(() => term ? (hits?.map(hit => rows[hit.index]) ?? []) : rows, [term, rows, hits])
  const clear = () => {
    setQuery('')
    input.current?.focus({ preventScroll: true })
  }
  const leave = () => {
    const target = previous.current
    previous.current = null
    if (target?.isConnected && !target.matches(':disabled')) target.focus()
    else input.current?.blur()
  }
  const onKey = (event: KeyboardEvent<HTMLElement>) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey ||
        event.defaultPrevented || event.nativeEvent.isComposing || event.code !== 'KeyF') return
    if (!input.current || !(event.target instanceof HTMLElement)) return
    if (event.target.closest('dialog,[role=dialog],[role=menu],textarea,[contenteditable=true]')) return
    event.preventDefault()
    event.stopPropagation()
    if (event.target !== input.current) previous.current = event.target
    input.current.focus()
    input.current.select()
  }
  return { input, query, term, busy, hits, visible, setQuery, clear, leave, onKey, count: visible.length, total: rows.length }
}

export function useTrackView(tracks: Track[]) {
  const [order, setOrder] = useState<TrackOrder>('source')
  const ordered = useMemo(() => orderTracks(tracks, order), [order, tracks])
  const search = useShelfSearch(ordered)
  const duration = useMemo(() => runningTime(search.visible), [search.visible])
  return { ...search, order, setOrder, duration }
}

export function ShelfBar<Order extends string>({ search, label, placeholder, orders, order, onOrder, children, enter }: {
  search: SearchState
  label: string
  placeholder: string
  orders: Record<Order, string>
  order: Order
  onOrder: (value: Order) => void
  children?: ReactNode
  enter?: () => void
}) {
  const { query, term, input, setQuery, count, total, busy, clear } = search
  const note = busy ? 'Ищем…' : term ? count.toLocaleString('ru') + ' из ' + total.toLocaleString('ru') : ''
  return (
    <div role="search" aria-label={label} className={s.root}>
      <div className={s.bar}>
        <div className={s.field}>
          <Search size={16} aria-hidden />
          <input ref={input} value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              if (query) clear()
              else search.leave()
            } else if (enter && (event.key === 'ArrowDown' || event.key === 'Enter')) {
              event.preventDefault()
              event.stopPropagation()
              if (count && !busy && !event.repeat) enter()
            }
          }} type="text" spellCheck={false} autoComplete="off" maxLength={128}
            placeholder={placeholder} title={label + ' · Ctrl+F'} aria-label={label} aria-keyshortcuts="Control+f" />
          <span role="status" aria-atomic="true" className={s.result}>{note}</span>
          {query && <button className={s.clear} type="button" onClick={clear} title="Очистить" aria-label="Очистить поиск">
            <X size={15} aria-hidden />
          </button>}
        </div>
        <div className={s.sort} data-sorted={order !== 'source' || undefined}>
          <ArrowDownWideNarrow size={16} aria-hidden />
          <select value={order} aria-label="Сортировка" title="Сортировка"
            onChange={event => onOrder(event.target.value as Order)}>
            {(Object.keys(orders) as Order[]).map(key => <option value={key} key={key}>{orders[key]}</option>)}
          </select>
        </div>
        {children}
      </div>
    </div>
  )
}

export function ShelfResult({ search, message }: { search: SearchState; message: string }) {
  if (search.busy) return <div className={s.progress} aria-hidden />
  return (
    <EmptyState icon={<SearchX size={25} aria-hidden />} title="Совпадений нет" text={message}
      action={<Button variant="tinted" onClick={search.clear}>Сбросить поиск</Button>} />
  )
}
