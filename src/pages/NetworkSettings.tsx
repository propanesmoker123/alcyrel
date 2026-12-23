import { Activity, Check, ChevronDown, CircleAlert, Eye, EyeOff, Monitor, RotateCcw, Route, Server, SlidersHorizontal } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { SERVICES, serviceInfo } from '../app/service'
import { Button, IconButton, Spinner, Switch } from '../components/controls'
import { ServiceLogo } from '../components/ServiceLogo'
import {
  proxyIssue, readProxyConfig, saveNetworkProxy, testNetworkProxy, useNetworkProxy,
  type ProxyConfig, type ProxyTestResult,
} from '../lib/networkProxy'
import { flushAllPersisted } from '../lib/persist'
import { isTauri } from '../lib/tauri'
import s from './Settings.module.css'

interface AddressProps {
  id?: string
  label: string
  placeholder: string
  value: string
  invalid: boolean
  disabled: boolean
  maskEpoch?: number
  onChange: (address: string) => void
}

export function ProxyAddress({ id, label, placeholder, value, invalid, disabled, maskEpoch = 0, onChange }: AddressProps) {
  const hasCredentials = value.includes('@')
  const [visible, setVisible] = useState(false)
  const [prevEpoch, setPrevEpoch] = useState(maskEpoch)
  if (prevEpoch !== maskEpoch) {
    setPrevEpoch(maskEpoch)
    if (visible) setVisible(false)
  }
  const errorId = useId()
  const masked = hasCredentials && !visible
  const action = visible ? 'Скрыть адрес' : 'Показать адрес'
  return (
    <div className={s.proxyAddress}>
      <input id={id} className={s.nameInput} type={masked ? 'password' : 'text'} value={value}
        aria-label={label} aria-invalid={invalid} aria-describedby={invalid ? errorId : undefined}
        disabled={disabled} placeholder={placeholder}
        autoComplete="off" autoCorrect="off" spellCheck={false} autoCapitalize="off"
        onChange={event => {
          const next = event.currentTarget.value
          if (!next.includes('@')) setVisible(false)
          else if (!hasCredentials) setVisible(true)
          onChange(next)
        }} />
      {hasCredentials && (
        <IconButton plain size={34} label={action + ' · ' + label} data-tip={action}
          disabled={disabled} onClick={() => setVisible(!visible)}>
          {visible ? <EyeOff size={17} /> : <Eye size={17} />}
        </IconButton>
      )}
      {invalid && <span className={s.timerError} id={errorId} role="alert">
        {!value ? 'Укажите общий адрес или отдельный для каждой выбранной площадки.'
          : value.length > 1280 ? 'Адрес не должен превышать 1280 символов.'
            : value.includes('@') ? 'Проверьте адрес, порт и данные входа. Пример — http://логин:пароль@сервер:порт'
              : 'Укажите протокол, адрес сервера и порт от 1 до 65535.'}
      </span>}
    </div>
  )
}

function sameConfig(a: ProxyConfig, b: ProxyConfig) {
  return a.mode === b.mode && a.url === b.url &&
    SERVICES.every(({ id }) => a.services[id] === b.services[id] && a.overrides[id] === b.overrides[id])
}

function serviceStatus(result: ProxyTestResult | undefined, enabled: boolean, checking: boolean, override: string) {
  if (!enabled) return 'Напрямую'
  if (checking) return 'Проверка…'
  if (!result) return override ? 'Свой адрес' : 'Общий адрес'
  if (result.error) return <span className={s.proxyFailure}><CircleAlert size={13} aria-hidden />Недоступно</span>
  return <span className={s.proxySuccess}><Check size={14} aria-hidden />{result.latencyMs} мс</span>
}

export function NetworkSettings() {
  const { restartRequired, loadError } = useNetworkProxy()
  const [saved, setSaved] = useState<ProxyConfig>()
  const [draft, setDraft] = useState<ProxyConfig>()
  const [busy, setBusy] = useState<'test' | 'save' | 'restart'>()
  const [error, setError] = useState('')
  const [checked, setChecked] = useState(false)
  const [results, setResults] = useState<ProxyTestResult[]>([])
  const [justSaved, setJustSaved] = useState(false)
  const [maskEpoch, setMaskEpoch] = useState(0)
  const [retry, setRetry] = useState(0)
  const details = useRef<HTMLDetailsElement>(null)
  const fields = useRef<HTMLDivElement>(null)
  const addressId = useId()

  useEffect(() => {
    if (!isTauri()) return
    let active = true
    setError('')
    void readProxyConfig().then(config => {
      if (!active) return
      setSaved(config)
      setDraft(config)
      setMaskEpoch(n => n + 1)
    }).catch(() => {
      if (active) setError('Не удалось загрузить настройки прокси.')
    })
    return () => { active = false }
  }, [retry])

  if (!draft || !saved) return (
    <div className={s.row} data-setting="Сеть и прокси" tabIndex={-1}>
      {!isTauri() ? <span className={s.rowSub}>Настройки сети доступны в приложении для Windows.</span>
        : error ? <>
          <span className={s.timerError} role="alert">{error}</span>
          <Button onClick={() => setRetry(retry + 1)}>Повторить</Button>
        </> : <Spinner size={16} />}
    </div>
  )

  const custom = draft.mode === 'custom'
  // Switching back to system must never commit a half-typed address from the hidden fields.
  const config: ProxyConfig = custom ? draft : { ...saved, mode: 'system' }
  const dirty = !sameConfig(saved, config)
  const issue = proxyIssue(config)
  const locked = !!busy
  const selected = SERVICES.filter(({ id }) => draft.services[id]).length
  const failures = new Map<string, string[]>()
  for (const { service, error } of results) {
    if (error) failures.set(error, [...(failures.get(error) ?? []), serviceInfo(service).name])
  }
  const update = (patch: Partial<ProxyConfig>) => {
    setDraft({ ...draft, ...patch })
    setError('')
    setJustSaved(false)
    setResults([])
  }

  async function run(action: 'test' | 'save' | 'restart') {
    if (busy) return
    if (issue && action !== 'restart') {
      setChecked(true)
      if (issue !== 'url' && details.current) details.current.open = true
      requestAnimationFrame(() => fields.current?.querySelector<HTMLInputElement>('input[aria-invalid="true"]')?.focus())
      return
    }
    setBusy(action)
    setError('')
    setJustSaved(false)
    try {
      if (action === 'test') {
        setResults([])
        setResults(await testNetworkProxy(config))
      } else if (action === 'save') {
        await saveNetworkProxy(config)
        setSaved(config)
        setDraft(config)
        setMaskEpoch(n => n + 1)
        setChecked(false)
        setJustSaved(true)
      } else {
        const { relaunch } = await import('@tauri-apps/plugin-process')
        await flushAllPersisted()
        await relaunch()
      }
    } catch {
      // An IPC or transport error can include the submitted address. Never render it verbatim.
      setError(action === 'restart' ? 'Перезапустите Alcyrel вручную.'
        : action === 'save' ? 'Не удалось сохранить настройки. Проверьте адреса и доступ к хранилищу Windows.'
          : 'Проверка не удалась. Проверьте адрес и подключение к сети.')
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <>
      <div className={s.proxyHeader} role="group" aria-label="Сеть и прокси" data-setting="Сеть и прокси" tabIndex={-1}>
        <span className={s.proxyMark}><Route size={23} strokeWidth={1.8} aria-hidden /></span>
        <div className={s.rowText}>
          <h2 className={s.groupTitle}>Режим подключения</h2>
          <div className={s.rowSub}>{custom ? 'Выберите, какие площадки будут использовать прокси.' : 'Для всех площадок используются настройки Windows.'}</div>
        </div>
        <div className={s.expandChoice} role="radiogroup" aria-label="Режим подключения">
          <label><input type="radio" name="proxyMode" disabled={locked} checked={!custom}
            onChange={() => update({ mode: 'system' })} /><Monitor size={15} aria-hidden />Как в системе</label>
          <label><input type="radio" name="proxyMode" disabled={locked} checked={custom}
            onChange={() => update({ mode: 'custom' })} /><Server size={15} aria-hidden />Свой прокси</label>
        </div>
      </div>
      {loadError && <p className={s.modeNotice} role="alert">{loadError}</p>}
      {custom && (
        <div ref={fields}>
          <div className={s.proxyBody}>
            <label htmlFor={addressId} className={s.proxyHeading}>Адрес прокси</label>
            <div className={s.proxyEndpoint}>
              <ProxyAddress id={addressId} value={draft.url} label="Адрес прокси" placeholder="socks5://127.0.0.1:10808 или http://host:port"
                disabled={locked} invalid={checked && issue === 'url'} maskEpoch={maskEpoch} onChange={url => update({ url: url.trim() })} />
              <Button disabled={locked || !selected} onClick={() => void run('test')}>
                {busy === 'test' ? <><Spinner size={16} />Проверка…</> : <><Activity size={17} aria-hidden />Проверить</>}
              </Button>
            </div>
            <div className={s.proxyHelp}>
              <span>HTTP, HTTPS, SOCKS5 и SOCKS5H</span>
              <span>С авторизацией <code>http://логин:пароль@сервер:порт</code></span>
            </div>

            <h3 className={s.proxyHeading}>Через прокси <span>{selected} из {SERVICES.length}</span></h3>
            <div className={s.proxyServices} role="group" aria-label="Через прокси" aria-live="polite">
              {SERVICES.map(({ id, name }) => {
                const result = results.find(item => item.service === id)
                const enabled = draft.services[id]
                return (
                  <label key={id} className={s.proxyService}>
                    <span aria-hidden="true"><ServiceLogo id={id} size={34} /></span>
                    <span className={s.proxyServiceText}>
                      <span>{name}</span>
                      {serviceStatus(result, enabled, busy === 'test', draft.overrides[id])}
                    </span>
                    <Switch checked={enabled} label={name + ' через прокси'} disabled={locked}
                      onChange={next => update({ services: { ...draft.services, [id]: next } })} />
                  </label>
                )
              })}
            </div>
            {failures.size > 0 && (
              <div className={s.proxyErrors} role="alert">
                {Array.from(failures, ([message, names]) => (
                  <div key={message}><strong>{names.join(', ')}</strong> — {message}</div>
                ))}
              </div>
            )}
          </div>
          <details className={s.proxyOverrides} ref={details}>
            <summary>
              <SlidersHorizontal size={17} aria-hidden />
              Отдельный прокси для площадок
              <ChevronDown size={17} aria-hidden />
            </summary>
            <div className={s.proxyFields}>
              {SERVICES.map(({ id, name }) => (
                <div key={id}>
                  <label htmlFor={addressId + id}>{name}</label>
                  <ProxyAddress id={addressId + id} label={'Адрес прокси для ' + name} value={draft.overrides[id]} placeholder="Общий адрес"
                    disabled={locked} invalid={checked && issue === id} maskEpoch={maskEpoch}
                    onChange={url => update({ overrides: { ...draft.overrides, [id]: url.trim() } })} />
                </div>
              ))}
            </div>
          </details>
        </div>
      )}
      <div className={s.proxyFooter}>
        <div className={s.rowText} role="status">
          {error ? <span className={s.timerError}>{error}</span>
            : justSaved ? <span className={s.proxySuccess}><Check size={15} aria-hidden />Сохранено</span>
              : dirty && <span className={s.proxyPending}>Есть несохранённые изменения</span>}
        </div>
        <Button variant="primary" disabled={locked || (!dirty && !loadError)} onClick={() => void run('save')}>
          {busy === 'save' && <Spinner size={14} />}Сохранить
        </Button>
      </div>
      {restartRequired && (
        <div className={s.deviceBanner} role="status">
          <RotateCcw size={19} aria-hidden />
          <div className={s.rowText}>Для открытых плееров нужен перезапуск Alcyrel.</div>
          <Button variant="tinted" disabled={locked || dirty} onClick={() => void run('restart')}>Перезапустить</Button>
        </div>
      )}
    </>
  )
}
