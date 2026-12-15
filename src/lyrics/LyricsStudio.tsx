import {
  AlignCenter, AlignLeft, AudioLines, Blend, Check, ChevronDown, CircleDot, CloudFog, CloudRain,
  Droplet, Eclipse, Feather, Flame, Flower2, MoonStar, Orbit, Rainbow, RefreshCw,
  Snowflake, Sparkles, Spline, Star, Sun, Waves, X, type LucideIcon,
} from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import {
  KARAOKE_META, KARAOKE_STYLES, LYRIC_SIZES, PARTICLE_LEVELS, PARTICLE_SCENES, PARTICLE_STYLE_META,
  useSettings, type KaraokeStyle,
} from '../lib/settings'
import { chooseEffect } from '../lib/effectChoice'
import { EffectDice } from '../components/EffectDice'
import { useWindowVisibility } from '../lib/windowVisibility'
import type { ConcreteParticleStyle } from './effects'
import { paintWord, previewProgress } from './karaoke'
import { motifAt } from './meaning'
import { WordArt } from './WordArt'
import art from './WordArt.module.css'
import k from './Karaoke.module.css'
import s from './LyricsStudio.module.css'

type Look = [LucideIcon, string]
const wordIcons: Record<KaraokeStyle, Look> = {
  silk: [Feather, '#e4defa'],
  neon: [Sun, '#e2a6fa'], prism: [Rainbow, '#ffb7d4'], comet: [Star, '#ffd99e'],
  bounce: [Spline, '#ffbbcf'],
  liquid: [Droplet, '#85e3e6'], orbit: [Orbit, '#ffd9a2'], bloom: [Flower2, '#ffa8ca'],
  spectrum: [AudioLines, '#a0eed2'],
}
const particleIcons: Record<ConcreteParticleStyle, Look> = {
  bokeh: [Blend, '#edcafa'], rain: [CloudRain, '#a0d7ff'],
  embers: [Flame, '#ffb084'], stars: [Sparkles, '#d1c2ff'], mist: [CloudFog, '#c1cde8'],
  aurora: [Rainbow, '#8ae4d6'], petals: [Flower2, '#ffb2d0'], orbits: [Eclipse, '#f3d8b3'],
  fireflies: [CircleDot, '#e2ec93'], snow: [Snowflake, '#b2e0ff'], tide: [Waves, '#95e0ef'],
  constellations: [MoonStar, '#a9bafe'], meteors: [Star, '#ffd7a6'],
}

type Panel = 'karaoke' | 'particles'
const sizes = { small: 'Мелкий текст', normal: 'Обычный текст', large: 'Крупный текст' }
const levels = { soft: 'Мягко', normal: 'Обычно', bright: 'Ярко' }

interface GridProps<T extends string> {
  label: string
  columns?: 2 | 3
  styles: readonly T[]
  icons: Record<T, Look>
  metadata: Record<T, { label: string; desc: string; short?: string }>
  selected: T
  select: (style: T) => void
}

function StyleGrid<T extends string>({ label, columns = 2, styles, icons, metadata, selected, select }: GridProps<T>) {
  return (
    <div className={s.grid} data-columns={columns} role="radiogroup" aria-label={label}
      onKeyDown={event => {
        const index = styles.indexOf(selected)
        const delta = event.key === 'ArrowDown' ? columns : event.key === 'ArrowUp' ? -columns
          : event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
        if (!delta && event.key !== 'Home' && event.key !== 'End') return
        event.preventDefault()
        event.stopPropagation()
        let next = event.key === 'Home' ? 0 : event.key === 'End' ? styles.length - 1
          : (index + delta + styles.length) % styles.length
        // The last row of the particle picker spans both columns.
        if (styles.length % columns && Math.abs(delta) === columns) {
          if (index + delta === styles.length) next = styles.length - 1
          if (index === styles.length - 1 && delta > 0) next = 0
          if (index < columns && delta < 0) next = styles.length - 1
        }
        select(styles[next]!)
        event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus()
      }}>
      {styles.map(style => {
        const [Icon, tint] = icons[style]
        const item = metadata[style]
        const checked = style === selected
        return (
          <button key={style} type="button" role="radio" aria-checked={checked} tabIndex={checked ? 0 : -1}
            aria-label={item.label} title={item.desc} style={{ '--tint': tint } as CSSProperties}
            onClick={() => select(style)}>
            <Icon size={16} aria-hidden />
            <span>{item.short ?? item.label}</span>
            {checked && <Check size={14} strokeWidth={2.5} aria-hidden />}
          </button>
        )
      })}
    </div>
  )
}

function Toggle({ label, active, flip }: { label: string; active: boolean; flip: () => void }) {
  return (
    <button type="button" role="switch" aria-checked={active} className={s.toggle} onClick={flip}>
      {label}<span aria-hidden />
    </button>
  )
}

/** One short preview per selection, using exactly the same CSS as the live player. */
const samples = ['Слёзы', 'Огонь', 'Сердце', 'Снег', 'Бабочки', 'Луна', 'Море', 'Музыка', 'Гроза', 'Крылья', 'Время', 'Ветер', 'Розы', 'Звёзды', 'Эхо', 'Дождь', 'Осколки']
function WordSample({ style, still, semantic }: { style: KaraokeStyle; still: boolean; semantic: boolean }) {
  const [index, setIndex] = useState(0)
  const text = samples[index]!
  const motif = semantic ? motifAt([{ text }], 0) : undefined
  const node = useRef<HTMLSpanElement>(null)
  const visible = useWindowVisibility(st => st.visible)
  useLayoutEffect(() => {
    const el = node.current
    if (!el) return
    if (still || !visible) { paintWord(el, .58, true, true); return }
    let raf = 0
    let previous = -100
    const start = performance.now()
    const tick = (now: number) => {
      const elapsed = Math.max(0, now - start)
      if (elapsed - previous >= 30) {
        const progress = previewProgress(Math.min(2500, elapsed))
        paintWord(el, progress, progress > 0 && progress < 1, progress > .26)
        previous = elapsed
      }
      if (elapsed < 2500) raf = requestAnimationFrame(tick)
    }
    tick(start)
    return () => cancelAnimationFrame(raf)
  }, [style, still, visible, index, semantic])
  return (
    <button type="button" className={s.sample + ' ' + s.examples} aria-label="Следующий пример караоке"
      title="Показать другой пример" onClick={() => setIndex((index + 1) % samples.length)}>
      <span className={k.stage} data-karaoke={style}>
        <span className={k.active}><span ref={node} className={k.glyph + ' ' + art.paint} data-motif={motif}>
          {text}{motif && <WordArt motif={motif} />}
        </span></span>
      </span>
      <span>{KARAOKE_META[style].desc}</span>
      <RefreshCw size={14} aria-hidden />
    </button>
  )
}

export function LyricsStudio({ resolvedPreset, still, roll }: {
  resolvedPreset: ConcreteParticleStyle
  still: boolean
  roll: (choice?: ConcreteParticleStyle) => void
}) {
  const cfg = useSettings(st => st.lyrics)
  const update = useSettings(st => st.updateLyrics)
  const [panel, setPanel] = useState<Panel | null>(null)
  const wrap = useRef<HTMLDivElement>(null)
  const id = useId()
  const isWords = panel === 'karaoke'
  const semantic = cfg.semantic && cfg.wordSync && cfg.effects
  const name = isWords ? 'Стиль караоке' : 'Вид частиц'

  useLayoutEffect(() => {
    if (!panel) return
    const root = wrap.current
    root?.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="true"]')?.focus({ preventScroll: true })
  }, [panel])
  useEffect(() => {
    if (!panel) return
    const outside = (e: PointerEvent) => { if (!wrap.current?.contains(e.target as Node)) setPanel(null) }
    document.addEventListener('pointerdown', outside, true)
    return () => document.removeEventListener('pointerdown', outside, true)
  }, [panel])

  const close = () => {
    setPanel(null)
    wrap.current?.querySelector<HTMLButtonElement>('[aria-expanded="true"]')?.focus({ preventScroll: true })
  }
  const button = (key: Panel, label: string, icon: Look, on: boolean) => {
    const [Glyph, tint] = icon
    const expanded = panel === key
    return (
      <button className={s.trigger} type="button" aria-haspopup="dialog" aria-expanded={expanded}
        style={{ '--tint': tint } as CSSProperties} data-on={on && !still || undefined}
        aria-controls={expanded ? id : undefined} aria-label={label} title={label}
        onClick={() => setPanel(expanded ? null : key)}
        onContextMenu={event => { event.preventDefault(); event.stopPropagation(); setPanel(key) }}
        onKeyDown={event => {
          if (event.key === 'ArrowDown') { event.preventDefault(); setPanel(key) }
        }}>
        <Glyph size={15} aria-hidden /><span>{label}</span><ChevronDown size={11} aria-hidden />
      </button>
    )
  }

  return (
    <div className={s.studio} role="group" aria-label="Эффекты фона и текста" ref={wrap} data-still={still || undefined}
      onBlur={e => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setPanel(null) }}
      onKeyDown={e => {
        if (panel && e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          close()
        }
      }}>
      {button('karaoke', 'Караоке', wordIcons[cfg.karaokeStyle], cfg.effects && cfg.wordSync)}
      {button('particles', 'Частицы', particleIcons[resolvedPreset], cfg.particles)}
      {panel && (
        <div className={s.menu} role="dialog" aria-label={name} id={id} key={panel}>
          <div className={s.heading}>
            <strong>{name}</strong>
            <EffectDice label={isWords ? 'Случайный стиль караоке' : 'Случайные частицы'}
              current={isWords ? KARAOKE_META[cfg.karaokeStyle].label : PARTICLE_STYLE_META[resolvedPreset].label}
              still={still} temporary={!isWords && cfg.particleStyle === 'auto'} roll={() => {
                if (isWords) {
                  const karaokeStyle = chooseEffect(KARAOKE_STYLES, cfg.karaokeStyle)
                  if (karaokeStyle) update({ karaokeStyle, effects: true, wordSync: true })
                } else {
                  const particleStyle = chooseEffect(PARTICLE_SCENES, resolvedPreset)
                  if (!particleStyle) return
                  if (cfg.particleStyle === 'auto') {
                    roll(particleStyle)
                    if (!cfg.particles) update({ particles: true })
                  } else update({ particleStyle, particles: true })
                }
              }} />
            <button type="button" aria-label="Закрыть эффекты" onClick={close}><X size={15} aria-hidden /></button>
          </div>
          {still && <p className={s.notice}>Анимации приостановлены настройками движения или питания. Выбор сохранится.</p>}
          {isWords ? (
            <>
              <WordSample style={cfg.karaokeStyle} still={still} semantic={semantic} />
              <StyleGrid label="Стиль караоке" columns={3} styles={KARAOKE_STYLES} icons={wordIcons} metadata={KARAOKE_META}
                selected={cfg.karaokeStyle} select={karaokeStyle => update({ karaokeStyle, effects: true, wordSync: true })} />
              <div className={s.meaning}>
                <Toggle label="Эффекты по смыслу" active={semantic} flip={() => update(semantic
                  ? { semantic: false } : { semantic: true, wordSync: true, effects: true })} />
                <span>Капля на «слёзы», пламя на «огонь» и другие образы</span>
              </div>
              <div className={s.options}>
                <Toggle label="По словам" active={cfg.wordSync} flip={() => update({ wordSync: !cfg.wordSync })} />
                <Toggle label="Ритм-эффекты" active={cfg.effects} flip={() => update({ effects: !cfg.effects })} />
              </div>
              <div className={s.options}>
                <div className={s.pills} role="group" aria-label="Размер текста">
                  {LYRIC_SIZES.map((textSize, i) => (
                    <button type="button" key={textSize} aria-pressed={cfg.textSize === textSize} aria-label={sizes[textSize]}
                      title={sizes[textSize]} style={{ fontSize: 12 + i * 2.5 }} onClick={() => update({ textSize })}>А</button>
                  ))}
                </div>
                <div className={s.pills} role="group" aria-label="Выравнивание текста">
                  <button type="button" aria-label="По левому краю" aria-pressed={!cfg.centered}
                    onClick={() => update({ centered: false })}><AlignLeft size={16} aria-hidden /></button>
                  <button type="button" aria-label="По центру" aria-pressed={cfg.centered}
                    onClick={() => update({ centered: true })}><AlignCenter size={16} aria-hidden /></button>
                </div>
              </div>
            </>
          ) : (
            <>
              <div className={s.sample}>
                <strong>{PARTICLE_STYLE_META[resolvedPreset].short}</strong>
                <span>{PARTICLE_STYLE_META[resolvedPreset].desc}</span>
              </div>
              <StyleGrid label="Вид частиц" styles={PARTICLE_SCENES} icons={particleIcons} metadata={PARTICLE_STYLE_META}
                selected={resolvedPreset} select={(particleStyle: ConcreteParticleStyle) => update({ particleStyle, particles: true })} />
              <div className={s.options + ' ' + s.switches}>
                <Toggle label="Под трек" active={cfg.particleStyle === 'auto'}
                  flip={() => update({ particleStyle: cfg.particleStyle === 'auto' ? resolvedPreset : 'auto' })} />
                <Toggle label="Частицы" active={cfg.particles} flip={() => update({ particles: !cfg.particles })} />
                <Toggle label="Живой фон" active={cfg.ambientBg} flip={() => update({ ambientBg: !cfg.ambientBg })} />
              </div>
              <div className={s.pills} role="group" aria-label="Яркость частиц">
                {PARTICLE_LEVELS.map(particleLevel => (
                  <button type="button" key={particleLevel} aria-pressed={cfg.particleLevel === particleLevel}
                    onClick={() => update({ particleLevel })}>{levels[particleLevel]}</button>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}
