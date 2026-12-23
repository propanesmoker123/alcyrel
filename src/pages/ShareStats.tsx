import { Copy, Download, Image as ImageIcon, X } from 'lucide-react'
import { useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { useSheet } from '../app/sheetStore'
import { choiceIndex } from '../lib/choiceNavigation'
import { Button, IconButton, Switch } from '../components/controls'
import { dayMs } from '../player/listeningCalendar'
import { shareText, type Report } from '../player/listeningReport'
import { paintCard, palettes, type ListeningPalette } from './listeningArt'
import s from './Stats.module.css'

export function ShareStats({ report, palette }: { report: Report; palette: ListeningPalette }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const [theme, setTheme] = useState(palette)
  const choices = [palette, ...palettes]
  const [ready, setReady] = useState(false)
  // A preview never includes listening names until explicitly requested.
  const [include, setInclude] = useState(false)
  const revision = useRef(0)
  const [status, setStatus] = useState('')
  const [manual, setManual] = useState(false)
  const textBox = useRef<HTMLTextAreaElement>(null)
  const feedback = useRef<HTMLDivElement>(null)
  const feedbackId = useId()
  const text = shareText(report, include)

  const selectText = () => {
    textBox.current?.focus({ preventScroll: true })
    textBox.current?.select()
    feedback.current?.scrollIntoView({ block: 'nearest' })
  }
  useLayoutEffect(() => { if (manual) selectText() }, [manual])
  useLayoutEffect(() => {
    setManual(false)
    const ctx = ref.current?.getContext('2d')
    if (!ctx) {
      setReady(false)
      setStatus('Предпросмотр недоступен. Можно скопировать текст.')
      return () => { revision.current++ }
    }
    const draw = () => paintCard(ctx, report, theme, include)
    draw()
    setReady(true)
    setStatus('')
    let active = true
    if (document.fonts.status === 'loading') void document.fonts.ready.then(() => { if (active) draw() })
    return () => { active = false; revision.current++ }
  }, [report, theme, include])

  async function copy(asText: boolean) {
    const id = ++revision.current
    try {
      if (asText) {
        await navigator.clipboard.writeText(text)
      } else {
        const image = new Promise<Blob>((resolve, reject) => {
          ref.current!.toBlob((blob) => blob ? resolve(blob) : reject(new Error('PNG')), 'image/png')
        })
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': image })])
      }
      if (revision.current === id) {
        setManual(false)
        setStatus(asText ? 'Текст скопирован' : 'Карточка скопирована')
      }
    } catch {
      if (revision.current !== id) return
      if (asText) {
        setManual(true)
        if (manual) selectText()
        setStatus('Автоматическое копирование недоступно. Нажмите Ctrl+C.')
      } else setStatus('Буфер обмена недоступен. Сохраните PNG.')
    }
  }

  function download() {
    try {
      const link = document.createElement('a')
      link.href = ref.current!.toDataURL('image/png')
      if (!link.href.startsWith('data:image/png')) throw new Error('PNG')
      link.download = 'Alcyrel-' + new Date(report.from * dayMs).toISOString().slice(0, 10) + '-' + report.span + 'd.png'
      link.click()
    } catch {
      setStatus('Не удалось подготовить PNG. Можно скопировать текст.')
    }
  }

  return (
    <div className={s.share} data-manual={manual || undefined} style={{
      '--card-from': theme.start, '--card-to': theme.end, '--action-ink': theme.ink,
    } as CSSProperties}>
      <div className={s.head}>
        <h2>Поделиться статистикой</h2>
        <IconButton label="Закрыть" onClick={useSheet.getState().close}><X size={18} /></IconButton>
      </div>
      <div className={s.shareBody}>
        <canvas ref={ref} hidden={!ready} width={1200} height={720} role="img" aria-label={text} />
        <div className={s.options}>
          <div className={s.themes} role="group" aria-label="Цвет карточки" onKeyDown={event => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
            const next = choiceIndex(event.key, choices.indexOf(theme), choices.length)
            if (next === null) return
            event.preventDefault()
            event.stopPropagation()
            event.currentTarget.querySelectorAll('button')[next]?.focus({ preventScroll: true })
            setTheme(choices[next])
          }}>
            {choices.map((p) => <button key={p.title} type="button" aria-pressed={p === theme} tabIndex={p === theme ? 0 : -1}
              data-tip={p.title} aria-label={p.title} onClick={() => setTheme(p)}>
              <span style={{ background: 'linear-gradient(135deg,' + p.start + ',' + p.end + ')' }} />
            </button>)}
          </div>
          {!!report.songs.length && <div className={s.disclose}>
            Трек и исполнитель <Switch checked={include} onChange={setInclude} label="Показать трек и исполнителя" />
          </div>}
        </div>
        <div className={s.actions}>
          <Button variant="primary" disabled={!ready} onClick={() => void copy(false)}><ImageIcon size={16} /> Копировать</Button>
          <Button onClick={() => void copy(true)}><Copy size={16} /> Текст</Button>
          <Button disabled={!ready} onClick={download}><Download size={16} /> PNG</Button>
        </div>
      </div>
      {(!ready || manual) && <textarea ref={textBox} className={s.copyText} aria-label="Статистика для копирования"
        value={text} rows={6} aria-describedby={feedbackId} readOnly onFocus={event => event.currentTarget.select()} />}
      <div role="status" ref={feedback} id={feedbackId} className={s.status}>{status || (include ? 'Трек и исполнитель войдут в карточку и текст' : 'Без названий треков и имён исполнителей')}</div>
    </div>
  )
}
