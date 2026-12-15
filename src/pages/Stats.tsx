import { ChartNoAxesColumn, Headphones, History, MoonStar, MoreHorizontal, Share2, Sun, Sunrise, Sunset, Trash2 } from 'lucide-react'
import { useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { showMenu } from '../app/menu'
import { useRouter } from '../app/router'
import { SERVICES } from '../app/service'
import { useSheet } from '../app/sheetStore'
import { EmptyState } from '../components/cards'
import { Button, IconButton } from '../components/controls'
import { PageHeader } from '../components/PageHeader'
import { ServiceLogo } from '../components/ServiceLogo'
import { usePlaybackMesh } from '../components/Wallpaper'
import { choiceIndex } from '../lib/choiceNavigation'
import { pluralRu } from '../lib/format'
import { clearStats } from '../player/stats'
import { dateRange } from '../player/listeningCalendar'
import { duration, servicePercentages, type Report } from '../player/listeningReport'
import { usePlayer } from '../player/store'
import { listeningPalette } from './listeningArt'
import { useListeningView, type ListeningView } from './useListeningView'
import { Activity, MeasurePicker, PeriodPicker, Summary } from './StatsOverview'
import { StatsRanking } from './StatsRanking'
import s from './Stats.module.css'

function askClear() {
  useSheet.getState().open({
    kind: 'confirm', title: 'Очистить статистику?', confirmLabel: 'Очистить', danger: true,
    message: 'Время, графики и топы за все периоды будут удалены с этого устройства. Список «Недавние» сохранится.',
    onConfirm: clearStats,
  })
}

const playCount = (n: number) => n + ' ' + pluralRu(n, 'прослушивание', 'прослушивания', 'прослушиваний')
const hourLabel = (h: number) => String(h).padStart(2, '0') + ':00'

function chartKey(e: KeyboardEvent<HTMLElement>) {
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
  const buttons = Array.from(e.currentTarget.querySelectorAll('button'))
  const next = choiceIndex(e.key, buttons.indexOf(e.target as HTMLButtonElement), buttons.length)
  if (next === null) return
  e.preventDefault()
  e.stopPropagation()
  buttons[next].focus()
}

const parts = [
  { label: 'Ночь', tint: '#b1a1ff', icon: MoonStar },
  { label: 'Утро', tint: '#8bceee', icon: Sunrise },
  { label: 'День', tint: '#f9c386', icon: Sun },
  { label: 'Вечер', tint: '#f9a7c3', icon: Sunset },
] as const

const hourRange = (h: number) => hourLabel(h) + ' – ' + hourLabel((h + 1) % 24)

function Hours({ report: r }: { report: Report }) {
  const [hover, setHover] = useState<number | null>(null)
  const [focus, setFocus] = useState<number | null>(null)
  if (r.bestHour === null) return null
  const shown = (n: number) => !n && r.partialClock ? 'Нет данных' : duration(n)
  const cursor = focus ?? r.bestHour
  const selected = hover ?? cursor
  const peak = r.hours[r.bestHour]
  return (
    <section className={s.panel + ' ' + s.hours} aria-label="Ритм дня">
      <div className={s.head}>
        <h2>Когда слушаю</h2>
        <div className={s.readout}>
          {hover === null && focus === null && !r.partialClock && 'Пик активности · '}
          {hourRange(selected)} <b>{shown(r.hours[selected])}</b>
        </div>
      </div>
      {r.partialClock && <p className={s.context}>Разбивка по часам есть только для части периода: {duration(r.timedSeconds)} из {duration(r.seconds)}.</p>}
      <div className={s.clock} role="group" aria-label="Время по часам" onKeyDown={chartKey}
        onMouseLeave={() => setHover(null)}
        onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setFocus(null) }}>
        {parts.map(({ icon: Icon, label, tint }, part) => (
          <div key={label} className={s.part} style={{ '--tint': tint } as CSSProperties}>
            <div className={s.partTitle}><Icon size={16} aria-hidden />{label}<strong>{shown(r.parts[part])}</strong></div>
            <div className={s.hourBars}>
              {r.hours.slice(6 * part, 6 * (part + 1)).map((n, i) => {
                const h = part * 6 + i
                return <button key={h} type="button" tabIndex={cursor === h ? 0 : -1} aria-pressed={selected === h}
                  aria-label={hourRange(h) + ', ' + shown(n)} onClick={() => setFocus(h)} onMouseEnter={() => setHover(h)}
                  onFocus={() => { setFocus(h); setHover(null) }}>
                  <i style={{ height: n ? Math.max(8, n / peak * 100) + '%' : 3 }} data-empty={!n || undefined} />
                </button>
              })}
            </div>
            <div className={s.bounds} aria-hidden><span>{hourLabel(part * 6)}</span><span>{hourLabel((part + 1) * 6)}</span></div>
          </div>
        ))}
      </div>
    </section>
  )
}

function Platforms({ view }: { view: ListeningView }) {
  const { report: r, tint } = view
  const { metric, selected, mark, pin, setPreview } = tint
  const total = r[metric]
  const services = SERVICES.map(svc => ({ ...svc, amount: r.byService[svc.id]?.[metric] ?? 0 }))
    .filter(svc => svc.amount > 0).sort((a, b) => b.amount - a.amount)
  const shares = servicePercentages(services.map(svc => svc.amount))
  const percent = (i: number) => (shares[i] === 0 ? '<1' : shares[i] === 100 && services.length > 1 ? '>99' : shares[i]) + '%'
  const label = (n: number) => metric === 'plays' ? n.toLocaleString('ru') : duration(n)
  const active = services.findIndex(svc => svc.id === selected?.id)
  const [cursor, setCursor] = useState<typeof mark>(null)
  const hovering = useRef(false)
  const tab = services.findIndex(svc => svc.id === (cursor ?? mark))
  return (
    <section className={s.panel + ' ' + s.platforms} aria-label="Где слушаю">
      <div className={s.head}>
        <h2>Где слушаю</h2>
        <MeasurePicker view={view} label="Доли площадок" />
      </div>
      <div className={s.breakdown}>
        <div className={s.donut} aria-hidden data-highlight={active >= 0 || undefined}>
          <svg viewBox="0 0 100 100">
            {services.map(({ id, color, amount }, i) => {
              const part = amount / total * 100
              const offset = services.slice(0, i).reduce((sum, x) => sum + x.amount, 0) / total * 100
              return <circle key={id} cx="50" cy="50" r="43" pathLength="100" stroke={color}
                data-chosen={active === i || undefined}
                strokeDasharray={part + ' ' + Math.max(0, 100 - part)} strokeDashoffset={-offset} />
            })}
          </svg>
          {active < 0 ? <Headphones size={23} /> : <div className={s.focusShare}>
            <ServiceLogo id={services[active].id} size={19} /><b>{percent(active)}</b>
          </div>}
        </div>
        <div className={s.legendList} role="group" aria-label="Подсветить площадку на графике"
          onKeyDown={event => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
            const buttons = Array.from(event.currentTarget.querySelectorAll('button'))
            const next = choiceIndex(event.key, buttons.indexOf(event.target as HTMLButtonElement), buttons.length, true)
            if (next === null) return
            event.preventDefault()
            event.stopPropagation()
            buttons[next].focus()
          }}
          onMouseLeave={() => {
            if (hovering.current) setPreview(cursor)
            hovering.current = false
          }}
          onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget)) {
              hovering.current = false
              setPreview(null)
              setCursor(null)
            }
          }}>
          {services.map(({ id, name, amount, color }, i) => {
            const amountLabel = metric === 'plays' ? playCount(amount) : label(amount)
            const hint = mark === id ? 'Снять подсветку' : 'Показать долю на графике активности'
            return (
              <button className={s.service} key={id} type="button" style={{ '--brand': color } as CSSProperties}
                tabIndex={i === Math.max(0, tab) ? 0 : -1} aria-pressed={mark === id} data-current={active === i || undefined}
                aria-label={name + ', ' + amountLabel + ', ' + percent(i)} title={hint + ' · ' + name}
                onClick={() => { hovering.current = false; pin(id) }}
                onPointerEnter={event => {
                  if (event.pointerType === 'mouse') { hovering.current = true; setPreview(id) }
                }}
                onFocus={() => { hovering.current = false; setCursor(id); setPreview(id) }}>
                <ServiceLogo id={id} size={19} /><strong>{name}</strong>
                <span>{label(amount)}</span><b>{percent(i)}</b>
              </button>
            )
          })}
        </div>
      </div>
    </section>
  )
}

function Ranking({ view }: { view: ListeningView }) {
  const history = usePlayer(state => state.history)
  return <StatsRanking view={view} history={history} onSearch={q => useRouter.getState().push({ name: 'all-search', q })} />
}

export function Stats() {
  const view = useListeningView(SERVICES)
  const { report, overview, days, earlier, archived, focused, reset } = view
  const { colors: [primary, secondary] } = usePlaybackMesh()
  const palette = useMemo(() => listeningPalette(primary, secondary), [primary, secondary])
  const style = {
    '--stats-ink': palette.ink, '--stats-glow': palette.glow,
    '--stats-main': palette.start, '--stats-light': palette.end,
  } as CSSProperties
  const hasData = Boolean(report.seconds || report.plays)
  return (
    <div className={s.page} style={style} onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented || (!focused && !archived && !view.tint.mark)) return
      if (event.target instanceof Element && event.target.closest('input, textarea, [role="menu"], [role="dialog"]')) return
      event.preventDefault()
      event.stopPropagation()
      if (view.tint.mark) view.tint.pin(null)
      else reset()
    }}>
      <PageHeader title="Статистика" actions={<>
        <PeriodPicker view={view} />
        {hasData && <Button variant="tinted" title={'Поделиться · ' + report.range} aria-label="Поделиться"
          onClick={() => useSheet.getState().open({
            kind: 'share-stats', palette,
            report: { ...report, songs: report.songs.slice(0, 1), artists: report.artists.slice(0, 1) },
          })}>
          <Share2 size={16} aria-hidden /><span className={s.shareLabel}>Поделиться</span>
        </Button>}
        {days.length > 0 && (
          <IconButton label="Действия со статистикой" aria-haspopup="menu" onClick={(event) => showMenu(event, [
            { label: 'Очистить статистику', icon: <Trash2 size={16} />, danger: true, onSelect: askClear },
          ])}>
            <MoreHorizontal size={19} />
          </IconButton>
        )}
      </>} />
      {hasData ? <div className={s.dashboard}>
        <Summary view={view} />
        <Activity key={'calendar:' + overview.from + ':' + overview.to} view={view} />
        <Platforms view={view} />
        <Hours key={'clock:' + report.from + ':' + report.to} report={report} />
        <Ranking view={view} />
      </div> : <div className={s.empty}>
        <EmptyState icon={<ChartNoAxesColumn size={26} />} title={earlier ? 'В этом периоде пока тихо' : 'Ваша музыка в цифрах'}
          text={earlier ? 'Можно вернуться к последним прослушиваниям.' :
            'Включите трек. Время, площадки и любимые песни учитываются только на этом устройстве.'}
          action={earlier && <Button variant="tinted" onClick={() => view.go(earlier)}>
            <History size={16} aria-hidden />{dateRange(earlier)}
          </Button>}
        />
      </div>}
    </div>
  )
}
