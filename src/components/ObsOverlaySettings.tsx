import { Check, Copy, FileText, MonitorPlay, Music2 } from 'lucide-react'
import { useEffect, useId, useState, type CSSProperties } from 'react'
import { useArtworkSrc } from '../lib/artworkProxy'
import { choiceIndex } from '../lib/choiceNavigation'
import { formatTime } from '../lib/format'
import {
  OBS_DEFAULT_PORT,
  OBS_MAX_PORT,
  OBS_MIN_PORT,
  currentObsAccentHex,
  getObsOverlayStatus,
  hexToRgbCsv,
  obsOverlayUrls,
  obsRecommendedSize,
  useObsOverlayStatus,
  type ObsDisplayMode,
  type ObsOverlaySettings as ObsOverlayConfig,
  type ObsOverlayStyle,
} from '../lib/obsOverlay'
import { useSettings } from '../lib/settings'
import { isTauri } from '../lib/tauri'
import { usePlayer } from '../player/store'
import { spotifyPosition, useSpotify } from '../spotify/runtime'
import { isLocalTrack, serviceOf, type ServiceId } from '../vk/models'
import { Button, EqualizerBars, Switch } from './controls'
import { ServiceLogo } from './ServiceLogo'
import s from './ObsOverlaySettings.module.css'

export interface ObsOverlaySettingsProps {
  value: ObsOverlayConfig
  onChange: (patch: Partial<ObsOverlayConfig>) => void
  onToast?: (msg: string, tone?: 'info' | 'error') => void
}

const STYLE_OPTIONS: ReadonlyArray<{ value: ObsOverlayStyle; label: string; desc: string }> = [
  {
    value: 'island',
    label: 'Остров',
    desc: 'Тёмная стеклянная капсула с мягкой подсветкой в цвет обложки',
  },
  {
    value: 'card',
    label: 'Карточка',
    desc: 'Студийная карточка с крупной обложкой и живым таймером',
  },
  {
    value: 'minimal',
    label: 'Минимал',
    desc: 'Без подложки — аккуратно ложится прямо поверх геймплея',
  },
]

const DISPLAY_MODE_OPTIONS: ReadonlyArray<{ value: ObsDisplayMode; label: string }> = [
  { value: 'always', label: 'Всегда, пока играет' },
  { value: 'onChange', label: 'При смене трека' },
]

const HIDE_PAUSE_PRESETS = [
  { value: 0, label: 'Не скрывать' },
  { value: 5, label: 'Через 5 сек' },
  { value: 8, label: 'Через 8 сек' },
  { value: 15, label: 'Через 15 сек' },
] as const

const SERVICE_NAMES: Record<ServiceId, string> = {
  vk: 'VK Музыка',
  sc: 'SoundCloud',
  spotify: 'Spotify',
  youtube: 'YouTube',
}

function AlcyrelMark() {
  const gradId = useId()
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#c084fc" />
          <stop offset="100%" stopColor="#7c3aed" />
        </linearGradient>
      </defs>
      <path d="M7.4 3.4L19.6 10.6L7.4 13.4Z" fill={`url(#${gradId})`} />
      <path d="M4.6 15.2L20.4 11.8L4.6 20.8Z" fill={`url(#${gradId})`} />
    </svg>
  )
}

interface PreviewTrack {
  title: string
  artist: string
  service: ServiceId | 'local'
  serviceName: string
  cover?: string
  duration: number
  position: number
  playing: boolean
}

function usePreviewTrack(): PreviewTrack {
  const playerTrack = usePlayer((p) => p.current)
  const playerPlaying = usePlayer((p) => p.isPlaying)
  const playerPos = usePlayer((p) => p.position)
  const playerDur = usePlayer((p) => p.duration)
  const spOwner = useSpotify((x) => x.owner)
  const spTrack = useSpotify((x) => x.track)
  const spPlaying = useSpotify((x) => x.playing)
  const spAt = useSpotify((x) => x.at)

  if (spOwner && spTrack) {
    return {
      title: spTrack.title || 'Midnight Tape',
      artist: spTrack.artist || 'Alcyrel Studio',
      service: 'spotify',
      serviceName: SERVICE_NAMES.spotify,
      cover: spTrack.coverLarge ?? spTrack.cover,
      duration: spTrack.duration,
      position: spotifyPosition({ track: spTrack, playing: spPlaying, at: spAt }),
      playing: spPlaying,
    }
  }

  if (playerTrack) {
    const local = isLocalTrack(playerTrack)
    const svc = serviceOf(playerTrack)
    return {
      title: playerTrack.title || 'Midnight Tape',
      artist: playerTrack.artist || 'Alcyrel Studio',
      service: local ? 'local' : svc,
      serviceName: local ? 'Локальный' : SERVICE_NAMES[svc],
      cover: playerTrack.cover?.l || playerTrack.cover?.m || playerTrack.cover?.s,
      duration: playerTrack.isLive ? 0 : playerDur || playerTrack.duration,
      position: playerPos,
      playing: playerPlaying,
    }
  }

  return {
    title: 'Midnight Tape',
    artist: 'Alcyrel Studio',
    service: 'vk',
    serviceName: SERVICE_NAMES.vk,
    cover: undefined,
    duration: 204,
    position: 86,
    playing: true,
  }
}

function useObsPreviewAccent(service?: string): { hex: string; rgb: string } {
  const accentSetting = useSettings((st) => st.accent)
  const [hex, setHex] = useState(() => currentObsAccentHex(service))

  useEffect(() => {
    const sync = () => setHex(currentObsAccentHex(service))
    sync()
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined' || !document.documentElement) {
      return
    }
    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] })
    return () => observer.disconnect()
  }, [service, accentSetting])

  return { hex, rgb: hexToRgbCsv(hex) }
}

export function ObsOverlaySettings({ value, onChange, onToast }: ObsOverlaySettingsProps) {
  const desktop = isTauri()
  const status = useObsOverlayStatus()
  const preview = usePreviewTrack()
  const previewAccent = useObsPreviewAccent(preview.service)
  const coverSrc = useArtworkSrc(preview.cover)
  const [brokenCover, setBrokenCover] = useState<string>()
  const [copiedKey, setCopiedKey] = useState<'overlay' | 'txt' | null>(null)
  const [portDraft, setPortDraft] = useState(() => String(value.port))
  const portErrorId = useId()

  useEffect(() => {
    setPortDraft(String(value.port))
  }, [value.port])

  useEffect(() => {
    if (!desktop) return
    void getObsOverlayStatus()
  }, [desktop])

  useEffect(() => {
    if (!copiedKey) return
    const timer = setTimeout(() => setCopiedKey(null), 1800)
    return () => clearTimeout(timer)
  }, [copiedKey])

  const urls = status.running ? status : obsOverlayUrls(value.port)
  const size = obsRecommendedSize(value.style)
  const styleMeta = STYLE_OPTIONS.find((o) => o.value === value.style) ?? STYLE_OPTIONS[0]!
  const showCoverImg = Boolean(coverSrc && coverSrc !== brokenCover)
  const progressPct =
    preview.duration > 0 ? Math.min(100, Math.max(0, (preview.position / preview.duration) * 100)) : 42

  const parsedPort = /^\d+$/.test(portDraft.trim()) ? Number(portDraft.trim()) : Number.NaN
  const portInvalid =
    portDraft.trim() !== '' &&
    (!Number.isInteger(parsedPort) || parsedPort < OBS_MIN_PORT || parsedPort > OBS_MAX_PORT)

  const commitPort = () => {
    const trimmed = portDraft.trim()
    if (!trimmed) {
      setPortDraft(String(OBS_DEFAULT_PORT))
      if (value.port !== OBS_DEFAULT_PORT) onChange({ port: OBS_DEFAULT_PORT })
      return
    }
    if (!/^\d+$/.test(trimmed)) {
      setPortDraft(String(value.port))
      return
    }
    const n = Number(trimmed)
    if (!Number.isInteger(n) || n < OBS_MIN_PORT || n > OBS_MAX_PORT) {
      setPortDraft(String(value.port))
      return
    }
    if (n !== value.port) onChange({ port: n })
  }

  const copyText = async (text: string, kind: 'overlay' | 'txt', message: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(kind)
      onToast?.(message, 'info')
    } catch {
      onToast?.('Не удалось скопировать ссылку', 'error')
    }
  }

  const liveBadgeState = status.error ? 'error' : value.enabled && status.running ? 'live' : 'idle'
  const liveBadgeLabel = status.error
    ? 'Ошибка порта'
    : value.enabled && status.running
      ? `В эфире · :${status.port}`
      : 'Предпросмотр'

  const toggleSub = !desktop ? (
    'Доступно в приложении для Windows'
  ) : status.error ? (
    <span role="alert" className={s.errorText}>
      {status.error}
    </span>
  ) : value.enabled && status.running ? (
    `Запущен: ${status.url}`
  ) : value.enabled ? (
    'Запуск локального сервера…'
  ) : (
    'Выключен — сервер не запускается'
  )

  const hasCustomPausePreset = !HIDE_PAUSE_PRESETS.some((p) => p.value === value.hideOnPauseSec)

  return (
    <div className={s.root}>
      {/* Live transparent-canvas studio preview */}
      <div className={s.previewStage} aria-label="Предпросмотр OBS-виджета">
        <div className={s.previewHead}>
          <span className={s.livePill} data-state={liveBadgeState}>
            <span className={s.liveDot} aria-hidden="true" />
            {liveBadgeLabel}
          </span>
          <span className={s.sizePill}>
            {size.width} × {size.height} px
          </span>
        </div>

        <div className={s.previewCenter}>
          <div
            className={s.previewWidget}
            data-style={value.style}
            style={
              {
                '--obs-accent': previewAccent.hex,
                '--obs-accent-rgb': previewAccent.rgb,
                '--accent': previewAccent.hex,
                '--accent-text': previewAccent.hex,
              } as CSSProperties
            }
          >
            <div className={s.previewCover}>
              {showCoverImg ? (
                <img
                  src={coverSrc}
                  alt=""
                  referrerPolicy="no-referrer"
                  onError={() => setBrokenCover(coverSrc)}
                />
              ) : (
                <Music2 size={22} strokeWidth={1.9} aria-hidden="true" />
              )}
            </div>

            <div className={s.previewBody}>
              {(value.showPlatform || value.showBrand || value.style === 'card') && (
                <div className={s.previewMeta}>
                  {value.showPlatform && (
                    <span className={s.platformBadge} data-service={preview.service}>
                      {preview.service === 'local' ? (
                        <Music2 size={11} strokeWidth={2.4} color="#c084fc" aria-hidden="true" />
                      ) : (
                        <ServiceLogo id={preview.service} size={13} tone="brand" shape="circle" />
                      )}
                      <span>{preview.serviceName}</span>
                    </span>
                  )}
                  <span className={s.previewMetaRight}>
                    {value.showBrand && (
                      <span className={s.brandBadge}>
                        <AlcyrelMark />
                        <span>Alcyrel</span>
                      </span>
                    )}
                    {value.style === 'card' && (
                      <EqualizerBars playing={preview.playing} height={13} width={3} gap={2.5} />
                    )}
                  </span>
                </div>
              )}

              <div className={s.previewTitle}>{preview.title}</div>
              <div className={s.previewArtist}>{preview.artist}</div>

              {(value.style === 'card' || value.style === 'minimal') && (
                <div className={s.inlineProgress}>
                  <div className={s.inlineBar}>
                    <i style={{ width: `${progressPct}%` }} />
                  </div>
                  {value.style === 'card' && (
                    <span className={s.previewTime}>
                      {preview.duration > 0
                        ? `${formatTime(preview.position)} / ${formatTime(preview.duration)}`
                        : 'LIVE'}
                    </span>
                  )}
                </div>
              )}
            </div>

            {value.style !== 'card' && (
              <EqualizerBars playing={preview.playing} height={16} width={3} gap={2.5} />
            )}

            {value.style === 'island' && (
              <div className={s.islandProgress} aria-hidden="true">
                <i style={{ width: `${progressPct}%` }} />
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Master toggle */}
      <div
        role="group"
        aria-label="Виджет для стримов (OBS)"
        tabIndex={-1}
        data-setting="Виджет для стримов (OBS)"
        className={s.row}
      >
        <div className={s.rowText}>
          <div className={s.rowTitle}>Виджет для стримов (OBS)</div>
          <div className={s.rowSub}>{toggleSub}</div>
        </div>
        <Switch
          label="Виджет для стримов (OBS)"
          checked={value.enabled}
          disabled={!desktop}
          onChange={(enabled) => onChange({ enabled })}
        />
      </div>

      {/* URL & quick copy bar */}
      <div
        role="group"
        aria-label="Ссылка для OBS"
        tabIndex={-1}
        data-setting="Ссылка для OBS"
        className={`${s.row} ${s.rowStacked}`}
      >
        <div className={s.urlBar}>
          <code className={s.urlBox} data-tip={urls.url}>
            {urls.url}
          </code>
          <div className={s.urlActions}>
            <Button
              variant="primary"
              onClick={() => void copyText(urls.url, 'overlay', 'Ссылка для OBS скопирована')}
            >
              {copiedKey === 'overlay' ? <Check size={14} strokeWidth={2.5} /> : <Copy size={14} />}
              Скопировать ссылку для OBS
            </Button>
            <Button
              variant="gray"
              title="Текстовый файл «Исполнитель — Трек» для чат-ботов и команды !song"
              onClick={() =>
                void copyText(urls.txtUrl, 'txt', 'Ссылка на now-playing.txt скопирована')
              }
            >
              {copiedKey === 'txt' ? <Check size={14} strokeWidth={2.5} /> : <FileText size={14} />}
              .txt (!song)
            </Button>
          </div>
        </div>
        <div className={s.urlMeta}>
          <span>
            Рекомендуемый размер в OBS: <strong>{size.width} × {size.height} px</strong> (векторно масштабируется под любой размер)
          </span>
          <span>Только локально (127.0.0.1)</span>
        </div>
      </div>

      {/* Widget style selector */}
      <div
        role="group"
        aria-label="Стиль виджета"
        tabIndex={-1}
        data-setting="Стиль виджета"
        className={s.row}
      >
        <div className={s.rowText}>
          <div className={s.rowTitle}>Стиль виджета</div>
          <div className={s.rowSub}>{styleMeta.desc}</div>
        </div>
        <div className={s.choiceGroup} role="radiogroup" aria-label="Стиль виджета OBS">
          {STYLE_OPTIONS.map((opt, index) => (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={value.style === opt.value}
              tabIndex={value.style === opt.value ? 0 : -1}
              className={s.choiceBtn}
              onClick={() => onChange({ style: opt.value })}
              onKeyDown={(event) => {
                const next = choiceIndex(event.key, index, STYLE_OPTIONS.length, true)
                if (next === null) return
                event.preventDefault()
                event.stopPropagation()
                onChange({ style: STYLE_OPTIONS[next]!.value })
                event.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus()
              }}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Display mode */}
      <div
        role="group"
        aria-label="Режим показа"
        tabIndex={-1}
        data-setting="Режим показа"
        className={s.row}
      >
        <div className={s.rowText}>
          <div className={s.rowTitle}>Режим показа</div>
          <div className={s.rowSub}>
            {value.displayMode === 'always'
              ? 'Название и исполнитель видны всё время, пока играет трек'
              : 'Плавно появляется на 8 секунд при смене трека'}
          </div>
        </div>
        <div className={s.choiceGroup} role="radiogroup" aria-label="Режим показа виджета">
          {DISPLAY_MODE_OPTIONS.map((opt, index) => (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={value.displayMode === opt.value}
              tabIndex={value.displayMode === opt.value ? 0 : -1}
              className={s.choiceBtn}
              onClick={() => onChange({ displayMode: opt.value })}
              onKeyDown={(event) => {
                const next = choiceIndex(event.key, index, DISPLAY_MODE_OPTIONS.length, true)
                if (next === null) return
                event.preventDefault()
                event.stopPropagation()
                onChange({ displayMode: DISPLAY_MODE_OPTIONS[next]!.value })
                event.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus()
              }}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Auto-hide on pause */}
      <div
        role="group"
        aria-label="Скрывать на паузе"
        tabIndex={-1}
        data-setting="Скрывать на паузе"
        className={s.row}
      >
        <div className={s.rowText}>
          <div className={s.rowTitle}>Скрывать на паузе</div>
          <div className={s.rowSub}>
            {value.hideOnPauseSec === 0
              ? 'Виджет остаётся на экране даже во время паузы'
              : 'Через сколько секунд скрывать виджет после паузы'}
          </div>
        </div>
        <select
          aria-label="Скрывать виджет на паузе"
          className={s.select}
          value={value.hideOnPauseSec}
          onChange={(e) => onChange({ hideOnPauseSec: Number(e.target.value) })}
        >
          {HIDE_PAUSE_PRESETS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
          {hasCustomPausePreset && (
            <option value={value.hideOnPauseSec}>Через {value.hideOnPauseSec} сек</option>
          )}
        </select>
      </div>

      {/* Platform badge switch */}
      <div
        role="group"
        aria-label="Показывать площадку"
        tabIndex={-1}
        data-setting="Показывать площадку"
        className={s.row}
      >
        <div className={s.rowText}>
          <div className={s.rowTitle}>Показывать площадку</div>
          <div className={s.rowSub}>Значок VK Музыки, SoundCloud, Spotify, YouTube или локального файла</div>
        </div>
        <Switch
          label="Показывать площадку"
          checked={value.showPlatform}
          onChange={(showPlatform) => onChange({ showPlatform })}
        />
      </div>

      {/* Alcyrel brand switch */}
      <div
        role="group"
        aria-label="Показывать логотип Alcyrel"
        tabIndex={-1}
        data-setting="Показывать логотип Alcyrel"
        className={s.row}
      >
        <div className={s.rowText}>
          <div className={s.rowTitle}>Показывать логотип Alcyrel</div>
          <div className={s.rowSub}>Небольшая эмблема Alcyrel в углу виджета</div>
        </div>
        <Switch
          label="Показывать логотип Alcyrel"
          checked={value.showBrand}
          onChange={(showBrand) => onChange({ showBrand })}
        />
      </div>

      {/* Port input */}
      <div
        role="group"
        aria-label="Порт локального сервера"
        tabIndex={-1}
        data-setting="Порт локального сервера"
        className={s.row}
      >
        <div className={s.rowText}>
          <div className={s.rowTitle}>Порт локального сервера</div>
          <div className={s.rowSub}>
            {portInvalid ? (
              <span id={portErrorId} role="alert" className={s.errorText}>
                Укажите число от {OBS_MIN_PORT} до {OBS_MAX_PORT}
              </span>
            ) : (
              `По умолчанию ${OBS_DEFAULT_PORT} · Enter сохранит новый порт`
            )}
          </div>
        </div>
        <input
          className={s.portInput}
          aria-label="Порт OBS-виджета"
          inputMode="numeric"
          autoComplete="off"
          maxLength={5}
          value={portDraft}
          aria-invalid={portInvalid}
          aria-describedby={portInvalid ? portErrorId : undefined}
          onChange={(e) => setPortDraft(e.target.value.replace(/[^\d]/g, ''))}
          onBlur={commitPort}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Enter') {
              event.preventDefault()
              event.stopPropagation()
              commitPort()
              event.currentTarget.blur()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              setPortDraft(String(value.port))
              event.currentTarget.blur()
            }
          }}
        />
      </div>

      {/* 3-step OBS quick hint */}
      <p className={s.guide}>
        <MonitorPlay size={16} strokeWidth={1.9} aria-hidden="true" />
        <span>
          <strong>OBS Studio</strong> → Источники → <strong>+</strong> → Браузер → вставить ссылку →
          задать размер <strong>{size.width} × {size.height} px</strong>
        </span>
      </p>
    </div>
  )
}
