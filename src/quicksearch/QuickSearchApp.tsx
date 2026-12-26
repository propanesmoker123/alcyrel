import { CircleAlert, Library, ListPlus, RotateCw, Search, SearchX, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { handleGlobalContextMenu } from '../app/defaultContextMenu'
import { ContextMenu } from '../app/ContextMenu'
import { ServiceLogo } from '../components/ServiceLogo'
import { Artwork } from '../components/Artwork'
import { EqualizerBars, Spinner } from '../components/controls'
import { TooltipHost } from '../components/Hint'
import { IconCheck, IconPause } from '../components/Icons'
import { EV, type QuickPlay, type QuickQuery, type QuickResults, type QuickTrack } from '../lib/events'
import { formatTime } from '../lib/format'
import { emitTo, invoke, isTauri, listen } from '../lib/tauri'
import type { ServiceId } from '../vk/models'
import { buildRows, firstTrack, indexOfKey, keyIntent, serviceSectionLabel, step } from './model'
import s from './quicksearch.module.css'

const SERVICE_META: Record<ServiceId, string> = {
  vk: 'VK',
  sc: 'SoundCloud',
  spotify: 'Spotify',
  youtube: 'YouTube',
}
const ALL_SERVICES: ServiceId[] = ['vk', 'sc', 'spotify', 'youtube']

/** How the panel talks to the main window; the browser demo swaps in a fake one. */
export interface QuickTransport {
  query(q: QuickQuery): void
  play(p: QuickPlay): void
  hide(): void
}

const tauriTransport: QuickTransport = {
  query: (q) => void emitTo('main', EV.quickQuery, q),
  play: (p) => void emitTo('main', EV.quickPlay, p),
  hide: () => void invoke('search_hide').catch(() => {}),
}

const DEBOUNCE = 140
const MIN_QUERY = 2

function TrackRow({
  track,
  id,
  selected,
  current,
  playing,
  queued,
  onHover,
  onPlay,
  onNext,
}: {
  track: QuickTrack
  id: string
  selected: boolean
  current: boolean
  playing: boolean
  queued: boolean
  onHover(): void
  onPlay(): void
  onNext(): void
}) {
  return (
    <div
      id={id}
      role="option"
      aria-selected={selected}
      aria-disabled={!track.playable || undefined}
      className={s.row}
      data-selected={selected || undefined}
      data-disabled={!track.playable || undefined}
      onMouseMove={onHover}
      onClick={() => track.playable && onPlay()}
    >
      <span className={s.cover}>
        <Artwork src={track.cover} size={40} radius={9} seed={track.key} />
        {current && (
          <span className={s.current} aria-label={playing ? 'Сейчас играет' : 'На паузе'}>
            {playing ? <EqualizerBars playing height={13} width={2.5} color="#fff" /> : <IconPause size={15} />}
          </span>
        )}
      </span>
      <span className={s.text}>
        <span className={s.title}>
          <span className={s.trunc}>
            {track.title}
            {track.subtitle && <span className={s.subtitle}> {track.subtitle}</span>}
          </span>
          {track.explicit && <span className={s.explicit}>E</span>}
        </span>
        <span className={`${s.artist} ${s.trunc}`}>{track.artist}</span>
      </span>
      {queued ? (
        <span className={s.queued}>
          <IconCheck size={13} /> Следующим
        </span>
      ) : selected && track.playable ? (
        <button
          type="button"
          className={s.nextBtn}
          data-tip="Включить после текущего (Shift+Enter)"
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation()
            onNext()
          }}
        >
          <ListPlus size={14} strokeWidth={2.2} /> Следующим
        </button>
      ) : (
        <span />
      )}
      <span className={s.duration}>{formatTime(track.duration)}</span>
    </div>
  )
}

/**
 * Quick search over every app (Ctrl+Alt+F): type, pick with the arrows, Enter plays,
 * Shift+Enter puts the track next, Esc or a click elsewhere closes the panel.
 */
export function QuickSearchApp() {
  const [q, setQ] = useState('')
  const [res, setRes] = useState<QuickResults | null>(null)
  const [serviceOverride, setServiceOverride] = useState<ServiceId | undefined>(undefined)
  const [availableServices, setAvailableServices] = useState<ServiceId[]>(ALL_SERVICES)
  const [selKey, setSelKey] = useState<string | null>(null)
  const [queued, setQueued] = useState<ReadonlySet<string>>(new Set())
  const transport = useRef(tauriTransport)
  const sent = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const activeService = serviceOverride ?? res?.service

  useEffect(() => {
    window.addEventListener('contextmenu', handleGlobalContextMenu)
    return () => window.removeEventListener('contextmenu', handleGlobalContextMenu)
  }, [])

  const rows = useMemo(() => {
    if (!res) return []
    return buildRows(res.own, res.others, serviceSectionLabel(res.service))
  }, [res])
  const at = indexOfKey(rows, selKey)
  const sel = at >= 0 ? at : firstTrack(rows)

  const sendQuery = useCallback((value: string, svc?: ServiceId) => {
    clearTimeout(timer.current)
    // Invalidate the previous result before the debounce window. Enter must never play the old query.
    const seq = ++sent.current
    setRes(null)
    setSelKey(null)
    timer.current = setTimeout(
      () => transport.current.query({ seq, q: value, ...(svc ? { service: svc } : {}) }),
      value.trim().length < MIN_QUERY ? 0 : DEBOUNCE,
    )
  }, [])

  const onResults = useCallback((r: QuickResults) => {
    if (r.seq !== sent.current) return
    if (r.accent) document.documentElement.style.setProperty('--accent', r.accent)
    document.documentElement.toggleAttribute('data-low-power', !!r.lowPower)
    if (Array.isArray(r.availableServices) && r.availableServices.length > 0) {
      setAvailableServices(r.availableServices)
    }
    setRes(r)
  }, [])

  const switchService = useCallback((nextSvc: ServiceId) => {
    setServiceOverride(nextSvc)
    setQueued(new Set())
    sendQuery(input.current?.value ?? q, nextSvc)
    input.current?.focus()
  }, [q, sendQuery])

  // Shown again: keep the last query but select it, so typing starts a new one.
  // Clear stale results immediately so Enter during debounce never plays a track from a previous service.
  const onOpen = useCallback(() => {
    setQueued(new Set())
    setServiceOverride(undefined)
    const el = input.current
    if (!el) return
    el.focus()
    el.select()
    sendQuery(el.value)
    // No entrance animation: Windows shows the window with its last frame already on screen,
    // so fading in from transparent would flash the panel away and back.
  }, [sendQuery])

  useEffect(() => {
    const offs = [listen<QuickResults>(EV.quickResults, (e) => onResults(e.payload)), listen(EV.quickOpen, onOpen)]
    const refocus = () => input.current?.focus()
    window.addEventListener('focus', refocus)
    return () => {
      clearTimeout(timer.current)
      offs.forEach((p) => void p.then((off) => off()))
      window.removeEventListener('focus', refocus)
    }
  }, [onResults, onOpen])

  // Browser dev only: search.html#demo answers from a fake library, #demo=query types it in (dropped from release builds)
  useEffect(() => {
    if (!import.meta.env.DEV || isTauri() || !location.hash.startsWith('#demo')) return
    void import('./demo').then((m) => {
      transport.current = m.demoTransport(onResults)
      onOpen()
      const typed = decodeURIComponent(location.hash.split('=')[1] ?? '')
      if (typed) {
        setQ(typed)
        sendQuery(typed)
      }
    })
  }, [onResults, onOpen, sendQuery])

  useEffect(() => {
    list.current?.querySelector('[data-selected]')?.scrollIntoView({ block: 'nearest' })
  }, [sel])

  const act = (key: string, next: boolean) => {
    transport.current.play({ key, next })
    if (next) setQueued((prev) => new Set(prev).add(key))
    else transport.current.hide()
  }

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey) return
    if (e.key === 'Tab') {
      const pool = availableServices.length > 0 ? availableServices : ALL_SERVICES
      if (pool.length > 1) {
        e.preventDefault()
        const idx = activeService ? pool.indexOf(activeService) : -1
        const nextIdx = (idx + (e.shiftKey ? -1 : 1) + pool.length) % pool.length
        switchService(pool[nextIdx]!)
      }
      return
    }
    const intent = keyIntent(e)
    if (!intent) return
    e.preventDefault()
    if (intent === 'close') return transport.current.hide()
    if (intent === 'up' || intent === 'down') {
      const i = step(rows, sel, intent === 'up' ? -1 : 1)
      const row = rows[i]
      if (row?.kind === 'track') setSelKey(row.track.key)
      return
    }
    const row = rows[sel]
    if (row?.kind === 'track' && row.track.playable) act(row.track.key, intent === 'next')
  }

  const searching = q.trim().length >= MIN_QUERY
  const loading = searching && (!res || res.loading)
  const selected = rows[sel]
  const retry = () => { input.current?.focus(); sendQuery(q, serviceOverride) }
  const retryButton = <button className={s.retry} type="button" onClick={retry}>
    <RotateCw size={14} aria-hidden />Повторить
  </button>

  return (
    <div
      className={s.stage}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) transport.current.hide()
      }}
    >
      <div className={s.panel} role="dialog" aria-label="Быстрый поиск"
        onKeyDown={e => { if (!e.defaultPrevented && e.key === 'Escape' && !e.nativeEvent.isComposing) transport.current.hide() }}>
        <div className={s.field}>
          <Search size={20} strokeWidth={2.2} className={s.fieldIcon} aria-hidden="true" />
          <input
            ref={input}
            className={s.input}
            value={q}
            placeholder="Трек или исполнитель"
            spellCheck={false}
            autoComplete="off"
            autoFocus
            role="combobox"
            aria-label="Найти трек"
            aria-expanded={searching && rows.length > 0}
            aria-controls={searching && rows.length > 0 ? "quick-results" : undefined}
            aria-autocomplete="list"
            aria-busy={loading}
            aria-activedescendant={selected?.kind === 'track' ? selected.id : undefined}
            onChange={(e) => {
              setQ(e.target.value)
              sendQuery(e.target.value, serviceOverride)
            }}
            onKeyDown={onKeyDown}
          />
          <div className={s.tools}>
            {loading && <Spinner size={15} />}
            {q && <button type="button" aria-label="Очистить поиск" data-tip="Очистить поиск"
              onClick={() => { setQ(''); sendQuery('', serviceOverride); input.current?.focus() }}>
              <X size={16} aria-hidden />
            </button>}
          </div>
        </div>
        {availableServices.length > 1 && (
          <div className={s.serviceChips} role="tablist" aria-label="Площадка поиска">
            {availableServices.map((svc) => (
              <button
                key={svc}
                type="button"
                role="tab"
                aria-selected={activeService === svc}
                className={s.serviceChip}
                data-active={activeService === svc || undefined}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => switchService(svc)}
              >
                <ServiceLogo id={svc} size={13} />
                <span>{SERVICE_META[svc]}</span>
              </button>
            ))}
          </div>
        )}

        {searching && rows.length > 0 && (
          <div ref={list} id="quick-results" className={s.list} role="listbox" aria-label="Найденные треки">
            {rows.map((r, i) =>
              r.kind === 'header' ? (
                <div key={r.id} className={s.header} role="presentation">
                  {r.id === 'own' ? <Library size={16} aria-hidden /> : <ServiceLogo id={res?.service ?? 'vk'} size={16} />}
                  {r.label}
                  <span className={s.count}>{r.id === 'own' ? res?.own.length : res?.others.length}</span>
                </div>
              ) : (
                <TrackRow
                  key={r.id}
                  id={r.id}
                  track={r.track}
                  selected={i === sel}
                  current={r.track.key === res?.playingKey}
                  playing={!!res?.playing}
                  queued={queued.has(r.track.key)}
                  onHover={() => i !== sel && r.track.playable && setSelKey(r.track.key)}
                  onPlay={() => act(r.track.key, false)}
                  onNext={() => act(r.track.key, true)}
                />
              ),
            )}

          </div>
        )}
        {searching && rows.length > 0 && (res?.ownPartial || res?.error) && (
          <div className={s.note} role="status">
            {res?.error ? <><CircleAlert size={15} aria-hidden /><span>{res.error}</span>{retryButton}</>
              : 'Загружаем остальные лайки SoundCloud…'}
          </div>
        )}
        {searching && !rows.length && (
          <div className={s.empty} role="status">
            {loading || res?.ownPartial && !res.error ? (
              <span>{res?.ownPartial ? 'Загружаем остальные лайки SoundCloud…' : 'Ищем музыку…'}</span>
            ) : res?.error ? (
              <><CircleAlert size={19} aria-hidden /><span>{res.error}</span>{retryButton}</>
            ) : (
              <><SearchX size={19} aria-hidden /><span>Ничего не нашлось. Попробуйте другое название.</span></>
            )}
          </div>
        )}
        <div className={s.footer} aria-hidden="true">
          <span>
            <kbd className={s.kbd}>↑</kbd>
            <kbd className={s.kbd}>↓</kbd> выбрать
          </span>
          <span>
            <kbd className={s.kbd}>Enter</kbd> играть
          </span>
          <span>
            <kbd className={s.kbd}>Shift</kbd>+<kbd className={s.kbd}>Enter</kbd> следующим
          </span>
          {availableServices.length > 1 && (
            <span>
              <kbd className={s.kbd}>Tab</kbd> площадка
            </span>
          )}
          <span className={s.footerEnd}>
            <kbd className={s.kbd}>Esc</kbd> закрыть
          </span>
        </div>
      </div>
      <ContextMenu />
      <TooltipHost />
    </div>
  )
}
