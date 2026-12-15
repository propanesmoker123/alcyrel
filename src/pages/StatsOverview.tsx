import { CalendarDays, ChevronLeft, ChevronRight, Clock3, Flame, Headphones, Play, Undo2, X } from 'lucide-react'
import { memo, useId, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { ServiceLogo } from '../components/ServiceLogo'
import { choiceIndex } from '../lib/choiceNavigation'
import { pluralRu } from '../lib/format'
import { bucketLabel, dateRange, type CalendarRange } from '../player/listeningCalendar'
import { dayLabel, duration, periods, type Period } from '../player/listeningReport'
import { silkField } from './listeningArt'
import type { ListeningView } from './useListeningView'
import s from './Stats.module.css'

const dayCount = (n: number) => n + ' ' + pluralRu(n, 'день', 'дня', 'дней')
const playCount = (n: number) => n.toLocaleString('ru') + ' ' + pluralRu(n, 'прослушивание', 'прослушивания', 'прослушиваний')
const options: readonly Period[] = [7, 30, 365]
const back = { 7: 'Вся неделя', 30: 'Весь месяц', 365: 'Весь год' }

export function PeriodPicker({ view }: { view: ListeningView }) {
  const { period, changePeriod } = view
  return (
    <div className={s.periods} role="group" aria-label="Период статистики"
      onKeyDown={event => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        const next = choiceIndex(event.key, options.indexOf(period), options.length)
        if (next === null) return
        event.preventDefault()
        event.stopPropagation()
        event.currentTarget.querySelectorAll('button')[next]?.focus({ preventScroll: true })
        changePeriod(options[next])
      }}>
      {options.map(n => <button key={n} type="button" ref={period === n ? view.periodRef : undefined}
        aria-pressed={period === n} tabIndex={period === n ? 0 : -1}
        title={'Последние ' + dayCount(n)} onClick={() => changePeriod(n)}>{periods[n]}</button>)}
    </div>
  )
}

function Dates({ view }: { view: ListeningView }) {
  const { report, period, go, reset, earlier, later, focused, archived } = view
  const canBrowse = Boolean(earlier || later)
  const date = useRef<HTMLSpanElement>(null)
  const nav = (next: boolean, range?: CalendarRange) => {
    const label = next ? 'Более поздние записи' : 'Более ранние записи'
    const Icon = next ? ChevronRight : ChevronLeft
    return <button type="button" tabIndex={range ? 0 : -1} aria-disabled={!range} aria-label={label}
      title={range ? label + ' · ' + dateRange(range) : 'Других записей нет'} onClick={() => go(range)}>
      <Icon aria-hidden size={16} />
    </button>
  }
  return (
    <div className={s.dates}>
      <div role="group" className={s.date} aria-label="Даты прослушивания" onKeyDown={event => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        event.stopPropagation()
        go(event.key === 'ArrowLeft' ? earlier : later)
      }}>
        {canBrowse ? nav(false, earlier) : <Headphones size={16} aria-hidden />}
        <span ref={date} role="status" tabIndex={-1}>{report.range}</span>
        {canBrowse && nav(true, later)}
      </div>
      {(focused || archived) && <button className={s.dateBack} type="button"
        onKeyDown={event => { if (event.key === 'Escape' && !view.tint.mark) date.current?.focus({ preventScroll: true }) }}
        title="Вернуться · Esc" onClick={() => { date.current?.focus({ preventScroll: true }); reset() }}>
        <Undo2 size={14} aria-hidden />{focused ? back[period] : 'К текущим датам'}
      </button>}
    </div>
  )
}

// Colour changes while the artwork is decoding update CSS variables rather
// than rasterising a second large canvas. The curves depend only on the range.
const SilkField = memo(function SilkField({ phase }: { phase: number }) {
  const gradient = useId()
  const field = silkField(phase)
  return (
    <div className={s.field} data-listening-field="" aria-hidden="true">
      <svg viewBox="0 0 1000 250" preserveAspectRatio="none" focusable="false">
        <defs>
          <linearGradient id={gradient} gradientUnits="userSpaceOnUse" x1="290" x2="1000" y1="0" y2="0">
            <stop offset="0" stopColor="var(--stats-main)" stopOpacity="0" />
            <stop offset=".51" stopColor="var(--stats-main)" />
            <stop offset=".8" stopColor="var(--stats-light)" />
            <stop offset="1" stopColor="var(--stats-main)" />
          </linearGradient>
        </defs>
        <g fill="none" stroke={'url(#' + gradient + ')'} strokeWidth="1.22">
          {field.map(({ sides, alpha }, i) => <path key={'s' + i} d={sides} opacity={alpha * .33} />)}
          {field.map(({ centre, alpha }, i) => <path key={'c' + i} d={centre} opacity={alpha * .87} />)}
        </g>
      </svg>
    </div>
  )
})

export function Summary({ view }: { view: ListeningView }) {
  const r = view.report
  const day = r.span === 1
  const peak = r.partialClock ? null : r.bestHour
  const delta = r.delta === null ? null : (r.delta > 0 ? '+' : '') + r.delta.toLocaleString('ru') + '%'
  const comparison = 'По сравнению с периодом ' + dateRange({ from: r.from - r.span, to: r.from - 1 })
  return (
    <section className={s.hero} aria-label="Итоги прослушивания" data-detail={view.focused || undefined}>
      <SilkField key={r.from} phase={r.period % 7 + r.activeDays / r.span} />
      <Dates view={view} />
      <div className={s.total}>
        <strong>{r.seconds ? duration(r.seconds) : playCount(r.plays)}</strong>
        {delta && <span title={comparison} aria-label={delta + ' ' + comparison}>{delta}</span>}
      </div>
      <div className={s.metrics}>
        {!!r.seconds && <div><small>Прослушивания</small><b>{r.plays.toLocaleString('ru')}</b></div>}
        {!day && <div><small>Дней с музыкой</small><b>{r.activeDays} <em>из {r.span}</em></b></div>}
        {!day && !!r.longest && <div><small><Flame size={14} aria-hidden /> Лучшая серия</small><b>{dayCount(r.longest)}</b></div>}
        {day && !!r.distinctSongs && <div><small>Разных треков</small><b>{r.distinctSongs.toLocaleString('ru')}</b></div>}
        {day && peak !== null && <div><small>Пик активности</small><b>{String(peak).padStart(2, '0')}:00</b></div>}
      </div>
    </section>
  )
}

function chartKey(event: KeyboardEvent<HTMLElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  const buttons = Array.from(event.currentTarget.querySelectorAll('button'))
  const next = choiceIndex(event.key, buttons.indexOf(event.target as HTMLButtonElement), buttons.length)
  if (next === null) return
  event.preventDefault()
  event.stopPropagation()
  buttons[next].focus()
}

export function MeasurePicker({ view, label }: { view: ListeningView; label: string }) {
  const { report, tint } = view
  const plays = tint.metric === 'plays'
  return (
    <div className={s.toggle} role="group" aria-label={label} onKeyDown={event => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      const next = choiceIndex(event.key, Number(plays), 2)
      if (next === null || !report.seconds || !report.plays) return
      event.preventDefault()
      event.stopPropagation()
      event.currentTarget.querySelectorAll('button')[next]?.focus({ preventScroll: true })
      tint.setMetric(next === 0 ? 'seconds' : 'plays')
    }}>
      <button type="button" disabled={!report.seconds} tabIndex={plays ? -1 : 0} aria-pressed={!plays}
        onClick={() => tint.setMetric('seconds')}>Время</button>
      <button type="button" disabled={!report.plays} tabIndex={plays ? 0 : -1} aria-pressed={plays}
        aria-label="Прослушивания" title="Количество прослушиваний" onClick={() => tint.setMetric('plays')}>
        <span className={s.measureName}>Прослушивания</span><Play className={s.measureIcon} size={14} aria-hidden />
      </button>
    </div>
  )
}

export function Activity({ view }: { view: ListeningView }) {
  const { overview: r, focused, archived, toggle } = view
  const chart = useRef<HTMLDivElement>(null)
  const focusChart = () => chart.current?.querySelector<HTMLButtonElement>('button[tabindex="0"]')?.focus({ preventScroll: true })
  const [hover, setHover] = useState<number | null>(null)
  const [focus, setFocus] = useState<number | null>(null)
  const { metric, selected, timeline, pin } = view.tint
  const plays = metric === 'plays'
  const measures = r.buckets.map(b => plays ? b.plays : b.seconds)
  const max = Math.max(...measures)
  const pinned = focused ? r.buckets.findIndex(b => b.from === view.report.from) : -1
  const cursor = focus ?? (pinned >= 0 ? pinned : measures.lastIndexOf(max))
  const active = hover ?? cursor
  const current = r.buckets[active] ?? r.buckets[0]
  const hasRecord = (b: typeof current) => Boolean(b.seconds || b.plays)
  const value = (b: typeof current) => !hasRecord(b) ? 'Нет записей' :
    plays ? playCount(b.plays) : b.seconds ? duration(b.seconds) : 'Время не сохранено'
  const canSelect = r.span > 1
  const month = r.period === 365
  const serviceValue = (i: number) => {
    const n = timeline?.[i]?.[metric] ?? 0
    return n ? (plays ? playCount(n) : duration(n)) : 'Нет записей'
  }
  return (
    <section className={s.panel + ' ' + s.activity} aria-label="Активность">
      <div className={s.head}>
        <h2>Активность{focused && <small className={s.distinct}>{periods[r.period]}</small>}</h2>
        <MeasurePicker view={view} label="Показатель" />
      </div>
      <div className={s.detail} onKeyDown={event => {
        if (event.key === 'Escape' && event.target instanceof HTMLButtonElement) focusChart()
      }}>
        <span>{bucketLabel(current)}</span><strong>{value(current)}</strong>
        {selected ? <button type="button" className={s.mark} style={{ '--brand': selected.color } as CSSProperties}
          aria-label={'Снять подсветку: ' + selected.name}
          title={selected.name + ' · ' + serviceValue(active) + ' · Снять подсветку'} onClick={() => { focusChart(); pin(null) }}>
          <ServiceLogo id={selected.id} size={14} />{serviceValue(active)}<X size={12} aria-hidden />
        </button> : focused ? <button type="button" onClick={() => { focusChart(); view.reset() }}>{back[r.period]}</button>
          : canSelect && <span className={s.selectHint}>{month ? 'Выберите месяц' : 'Выберите день'}</span>}
      </div>
      <div ref={chart} className={s.chart} data-period={r.period} data-tint={selected?.id}
        style={selected ? { '--brand': selected.color } as CSSProperties : undefined} role="group" aria-label="Активность по датам" onKeyDown={chartKey}
        onMouseLeave={() => setHover(null)}
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocus(null) }}>
        {r.buckets.map((b, i) => {
          const chosen = i === pinned
          const available = canSelect && hasRecord(b)
          const hint = !available ? '' : chosen ? ' · Снять выбор' : ' · Показать подробности'
          const date = bucketLabel(b)
          const overlay = selected ? ' · ' + selected.name + ': ' + serviceValue(i) : ''
          const share = timeline && measures[i] ? Math.min(1, timeline[i][metric] / measures[i]) : 0
          return (
            <button type="button" key={b.from} tabIndex={cursor === i ? 0 : -1}
              data-current={i === active || undefined} aria-pressed={chosen} aria-disabled={!available}
              onMouseEnter={() => setHover(i)} onClick={() => { if (available) toggle(b.from) }}
              onFocus={() => { setHover(null); setFocus(i) }}
              title={date + ' · ' + value(b) + overlay + hint}
              aria-label={date + ', ' + (hasRecord(b) ? [b.seconds ? duration(b.seconds) : '', playCount(b.plays)].filter(Boolean).join(', ') : 'нет записей') + overlay + hint}>
              <span className={s.column}><i style={{ '--ratio': measures[i] ? Math.max(.045, measures[i] / max) : .03 } as CSSProperties}
                data-empty={!measures[i] || undefined}>
                {timeline && share > 0 && <span style={{ height: share * 100 + '%' }} />}
              </i></span>
              <span className={s.legend}>{r.period === 30 && i % 5 !== 0 && i !== 29 && i !== r.buckets.length - 1 ? '' : b.label}</span>
            </button>
          )
        })}
      </div>
      <div className={s.facts}>
        {!!r.peak.seconds && <span><CalendarDays size={16} aria-hidden />Рекорд за день<strong>{dayLabel(r.peak.day)}, {duration(r.peak.seconds)}</strong></span>}
        {r.averageDay !== null && <span><Clock3 size={16} aria-hidden />За активный день<strong>{duration(r.averageDay)} в среднем</strong></span>}
        {!!r.currentStreak && r.span > 1 && <span><Flame size={16} aria-hidden />{archived ? 'Серия в конце' : 'Серия сейчас'}<strong>{dayCount(r.currentStreak)}</strong></span>}
      </div>
    </section>
  )
}
