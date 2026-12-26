import {
  AlignCenter, AlignLeft, AudioLines, Blend, Check, CircleDot, CircleSlash, CloudFog, CloudRain,
  Droplet, Eclipse, Feather, Flame, Flower2, MoonStar, MousePointer2, Orbit, Palette, Rainbow, RefreshCw,
  Snowflake, Sparkles, Spline, Star, Sun, WandSparkles, Waves, X, type LucideIcon,
} from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import {
  COVER_EFFECT_META, COVER_EFFECTS, KARAOKE_META, KARAOKE_STYLES, LYRIC_SIZES, PARTICLE_LEVELS, PARTICLE_STYLES, PARTICLE_STYLE_META,
  selectedParticleStyle, useSettings, type KaraokeStyle, type ParticleStyle,
} from '../lib/settings'
import { chooseEffect } from '../lib/effectChoice'
import { EffectDice } from '../components/EffectDice'
import { DockTool } from '../components/DockTool'
import { useWindowVisibility } from '../lib/windowVisibility'
import { usePlayer } from '../player/store'
import { isCursorPreset, type CursorPreset } from './cursorField'
import type { ConcreteParticleStyle } from './effects'
import { paintWord, previewProgress } from './karaoke'
import { useKaraokeLook } from './karaokeLook'
import { motifAt } from './meaning'
import { formatShift, shiftKeyFor, useLyricShiftStore, useTrackLyricShift } from './offset'
import { WordArt } from './WordArt'
import art from './WordArt.module.css'
import k from './Karaoke.module.css'
import s from './LyricsStudio.module.css'

type Look = [LucideIcon, string]
const wordIcons: Record<KaraokeStyle, Look> = {
  auto: [WandSparkles, '#e1c8ff'],
  silk: [Feather, '#e4defa'],
  neon: [Sun, '#e2a6fa'], prism: [Rainbow, '#ffb7d4'], comet: [Star, '#ffd99e'],
  bounce: [Spline, '#ffbbcf'],
  liquid: [Droplet, '#85e3e6'], orbit: [Orbit, '#ffd9a2'], bloom: [Flower2, '#ffa8ca'],
  spectrum: [AudioLines, '#a0eed2'],
}
const particleIcons: Record<ParticleStyle, Look> = {
  auto: [WandSparkles, '#e1c8ff'],
  bokeh: [Blend, '#edcafa'], rain: [CloudRain, '#a0d7ff'],
  embers: [Flame, '#ffb084'], stars: [Sparkles, '#d1c2ff'], mist: [CloudFog, '#c1cde8'],
  aurora: [Rainbow, '#8ae4d6'], petals: [Flower2, '#ffb2d0'], orbits: [Eclipse, '#f3d8b3'],
  fireflies: [CircleDot, '#e2ec93'], snow: [Snowflake, '#b2e0ff'], tide: [Waves, '#95e0ef'],
  constellations: [MoonStar, '#a9bafe'], meteors: [Star, '#ffd7a6'],
  off: [CircleSlash, '#c1c6d6'],
}

const cursorHint = {
  rain: 'Разгоняйте капли курсором и оставляйте круги на воде.',
  petals: 'Подхватывайте лепестки порывом ветра.',
} satisfies Record<CursorPreset, string>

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
            aria-label={item.label} data-tip={item.desc} style={{ '--tint': tint } as CSSProperties}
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
function WordSample({ style, still, semantic, note }: { style: KaraokeStyle; still: boolean; semantic: boolean; note?: string }) {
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
      data-tip="Показать другой пример" onClick={() => setIndex((index + 1) % samples.length)}>
      <span className={k.stage} data-karaoke={style}>
        <span className={k.active}><span ref={node} className={k.glyph + ' ' + art.paint} data-motif={motif}>
          {text}{motif && <WordArt motif={motif} />}
        </span></span>
      </span>
      <span>{note ?? KARAOKE_META[style].desc}</span>
      <RefreshCw size={14} aria-hidden />
    </button>
  )
}

export function LyricsStudio({ still, karaoke = true, activePreset }: {
  karaoke?: boolean
  still: boolean
  activePreset: ConcreteParticleStyle | 'off'
}) {
  const cfg = useSettings(st => st.lyrics)
  const coverEffect = useSettings(st => st.coverEffect)
  const updateSettings = useSettings(st => st.update)
  const part = selectedParticleStyle(cfg)
  const setParticleStyle = useSettings(st => st.setParticleStyle)
  const update = useSettings(st => st.updateLyrics)
  const look = useKaraokeLook(st => st.style)
  const currentTrack = usePlayer(p => p.current)
  const shiftId = shiftKeyFor(currentTrack)
  const canSync = useLyricShiftStore(st => Boolean(currentTrack?.key && st.syncedTrackKey === currentTrack.key))
  const lyricShift = useTrackLyricShift(shiftId)
  const nudgeShift = useLyricShiftStore(st => st.nudge)
  const resetShift = useLyricShiftStore(st => st.reset)
  const wordLook = look ?? cfg.karaokeStyle
  const autoNote = cfg.karaokeStyle === 'auto' && look ? 'Сейчас: ' + KARAOKE_META[look].label + ' · ' + KARAOKE_META.auto.desc : undefined
  const [panel, setPanel] = useState<Panel | null>(null)
  const wrap = useRef<HTMLDivElement>(null)
  const id = useId()
  const isWords = panel === 'karaoke'
  const semantic = cfg.semantic && cfg.wordSync && cfg.effects
  const name = isWords ? 'Стиль караоке' : 'Обложка и фон'
  const meta = PARTICLE_STYLE_META[part]
  const [SceneMark, sceneTint] = particleIcons[activePreset]
  const gesture = !still && isCursorPreset(activePreset) ? cursorHint[activePreset] : null
  const sceneCaption = part === 'auto' && !still
    ? 'Сейчас: ' + PARTICLE_STYLE_META[activePreset].short + '. '
    : ''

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
    const caption = key === 'particles' ? 'Фон' : label
    const current = cfg.karaokeStyle === 'auto' && look ? 'Авто: ' + KARAOKE_META[look].label : KARAOKE_META[cfg.karaokeStyle].label
    const hint = key === 'particles'
      ? 'Обложка и фон'
      : caption + ' · ' + (still ? 'движение отключено' : on ? current : 'выкл.')
    return (
      <DockTool label={label} caption={caption} hint={hint} tint={on && !still ? tint : undefined}
        aria-haspopup="dialog" aria-expanded={expanded} aria-controls={expanded ? id : undefined}
        onClick={() => setPanel(expanded ? null : key)}
        onContextMenu={event => { event.preventDefault(); event.stopPropagation(); setPanel(key) }}
        onKeyDown={event => {
          if (event.key === 'ArrowDown') { event.preventDefault(); setPanel(key) }
        }}>
        <Glyph size={16} aria-hidden />
      </DockTool>
    )
  }

  return (
    <div className={s.studio} role="group" aria-label={karaoke ? 'Эффекты фона и текста' : 'Эффекты фона'}
      ref={wrap} data-still={still || undefined}
      onBlur={e => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setPanel(null) }}
      onKeyDown={e => {
        if (panel && e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          close()
        }
      }}>
      {button('particles', 'Обложка и фон', [Palette, sceneTint], part !== 'off' || coverEffect !== 'off')}
      {karaoke && button('karaoke', 'Караоке', wordIcons[cfg.karaokeStyle], cfg.effects && cfg.wordSync)}
      {panel && (
        <div className={s.menu} role="dialog" aria-label={name} id={id} key={panel}>
          <div className={s.heading}>
            <strong>{name}</strong>
            {isWords && <EffectDice label="Случайный стиль караоке"
              current={KARAOKE_META[wordLook].label} still={still} roll={() => {
                const karaokeStyle = chooseEffect(KARAOKE_STYLES, wordLook)
                if (karaokeStyle) update({ karaokeStyle, effects: true, wordSync: true })
              }} />}
            <button type="button" aria-label="Закрыть эффекты" onClick={close}><X size={15} aria-hidden /></button>
          </div>
          {still && <p className={s.notice}>Анимации приостановлены настройками движения или питания. Выбор сохранится.</p>}
          {isWords ? (
            <>
              <WordSample style={wordLook} still={still} semantic={semantic} note={autoNote} />
              <StyleGrid label="Стиль караоке" columns={2} styles={KARAOKE_STYLES} icons={wordIcons} metadata={KARAOKE_META}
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
                      data-tip={sizes[textSize]} style={{ fontSize: 12 + i * 2.5 }} onClick={() => update({ textSize })}>А</button>
                  ))}
                </div>
                <div className={s.pills} role="group" aria-label="Выравнивание текста">
                  <button type="button" aria-label="По левому краю" aria-pressed={!cfg.centered}
                    onClick={() => update({ centered: false })}><AlignLeft size={16} aria-hidden /></button>
                  <button type="button" aria-label="По центру" aria-pressed={cfg.centered}
                    onClick={() => update({ centered: true })}><AlignCenter size={16} aria-hidden /></button>
                </div>
              </div>
              {shiftId && (
                <div className={s.offsetRow} role="group" aria-label="Сдвиг тайминга текста" data-disabled={!canSync || undefined}>
                  <span className={s.offsetLabel}>Синхронизация</span>
                  <div className={s.pills} data-tip={!canSync ? 'У этого текста нет временных меток' : undefined}>
                    <button type="button" disabled={!canSync} aria-label="Показать текст раньше на 0,2 секунды"
                      onClick={() => canSync && nudgeShift(shiftId, -200)}>−0,2 с</button>
                    <button type="button" disabled={!canSync} aria-label="Сбросить сдвиг текста"
                      data-tip={canSync ? 'Нажмите, чтобы сбросить сдвиг' : undefined}
                      aria-pressed={canSync && lyricShift !== 0}
                      onClick={() => canSync && resetShift(shiftId)}>{!canSync || lyricShift === 0 ? '0,0 с' : formatShift(lyricShift)}</button>
                    <button type="button" disabled={!canSync} aria-label="Показать текст позже на 0,2 секунды"
                      onClick={() => canSync && nudgeShift(shiftId, 200)}>+0,2 с</button>
                  </div>
                </div>
              )}
            </>
          ) : (
            <>
              <div className={s.coverOptions}>
                <strong>Эффект вокруг обложки</strong>
                <div className={s.pills} role="group" aria-label="Эффект вокруг обложки">
                  {COVER_EFFECTS.map(effect => (
                    <button type="button" key={effect} aria-pressed={coverEffect === effect}
                      data-tip={COVER_EFFECT_META[effect].desc} onClick={() => updateSettings({ coverEffect: effect })}>
                      {COVER_EFFECT_META[effect].label}
                    </button>
                  ))}
                </div>
                {currentTrack?.service === 'youtube' && coverEffect !== 'off' &&
                  <span>На YouTube эффект виден в режиме «Только звук».</span>}
              </div>
              <div className={s.sceneSample} style={{ '--tint': sceneTint } as CSSProperties}>
                <span className={s.sceneBadge}><SceneMark size={21} strokeWidth={1.7} aria-hidden /></span>
                <div>
                  <strong>{meta.label}</strong>
                  <span>{sceneCaption}{gesture && <MousePointer2 size={12} aria-hidden />}{gesture ?? meta.desc}</span>
                </div>
              </div>
              <StyleGrid label="Вид частиц" styles={PARTICLE_STYLES} icons={particleIcons} metadata={PARTICLE_STYLE_META}
                selected={part} select={setParticleStyle} />
              <div className={s.options}>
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
