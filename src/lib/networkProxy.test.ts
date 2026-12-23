import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProxyAddress } from '../pages/NetworkSettings'
import { invoke } from './tauri'
import {
  initNetworkProxy, isProxyAddress, proxyIssue, saveNetworkProxy, testNetworkProxy,
  useNetworkProxy, type ProxyConfig,
} from './networkProxy'

vi.mock('./tauri', () => ({ invoke: vi.fn(), isTauri: () => true }))
const call = vi.mocked(invoke)
const initial = useNetworkProxy.getInitialState()
const config: ProxyConfig = {
  mode: 'custom',
  url: 'socks5://name:secret@127.0.0.1:10808',
  services: initial.services,
  overrides: { vk: '', sc: 'https://proxy.local:443', spotify: '', youtube: '' },
}

afterEach(() => {
  call.mockReset()
  useNetworkProxy.setState(initial)
})

describe('proxy drafts', () => {
  it('accepts explicit default ports, IPv6 and escaped credentials', () => {
    for (const value of [
      'http://example.org:80', 'https://proxy:443/', 'http://[::1]:65535',
      'socks5://127.0.0.1:1', 'socks5h://user:pa%40ss@host:10808',
      'socks5://user:%20%23@сервер.рф:1080', 'http://user:pa:ss@x:80', `socks5://u:${'x'.repeat(255)}@host:80`,
    ]) expect(isProxyAddress(value)).toBe(true)
  })

  it('rejects invalid addresses before invoking the backend', async () => {
    for (const value of [
      'ftp://proxy:80', '127.0.0.1:80', 'http://proxy', 'https://:5000', 'http://x:0', 'https://x:65536',
      'http://x:abc', 'http://x:80/a', 'https://x:99?test', 'socks5://x:80#test', 'socks5://my host:80',
      'http://u:p@x:80@a:80', 'socks5:///host:123', 'http://x:80\\evil', 'http://host:123\n:456',
      'http://user@x:80', 'http://user:@x:80', 'https://:pass@x:80', 'http://u%3As:p@x:80',
      'http://user:%0d%0a@x:80', 'http://user:%xx@x:80', 'http://user:%ff@x:80',
      'http://%00:p@x:80', 'http://-server:80', 'socks5://a..b:80', 'socks5://a_b:80',
      'http://host%2eexample:80', 'socks5://999.1.1.1:1080',
      `socks5://u:${'я'.repeat(128)}@host:80`, `socks5h://${'x'.repeat(256)}:p@host:80`,
      `https://user:${'x'.repeat(1280)}@host:80`,
    ]) expect(isProxyAddress(value)).toBe(false)
    expect(proxyIssue({ ...config, url: '' })).toBe('url')
    expect(proxyIssue({ ...config, overrides: { ...config.overrides, sc: 'bad' } })).toBe('sc')
    expect(proxyIssue({ ...config, url: '', services: { vk: false, sc: true, spotify: false, youtube: false } })).toBeNull()
    const invalid = { ...config, url: 'http://user:secret@missing-port' }
    await expect(testNetworkProxy(invalid)).rejects.toThrow('Проверьте адрес прокси.')
    await expect(saveNetworkProxy(invalid)).rejects.toThrow('Проверьте адрес прокси.')
    expect(call).not.toHaveBeenCalled()
  })

  it('loads public routing state and never stores credentials in Zustand', async () => {
    call.mockResolvedValueOnce({ ...config, restartRequired: true })
    await initNetworkProxy()
    expect(call).toHaveBeenCalledWith('proxy_get_config', { routingOnly: true })
    expect(useNetworkProxy.getState()).toEqual({ mode: 'custom', services: initial.services, restartRequired: true, revision: 0 })
  })

  it('keeps a credential-store warning visible until the configuration is saved again', async () => {
    call.mockResolvedValueOnce({ ...config, restartRequired: false, loadError: 'Не удалось прочитать адрес.' })
    await initNetworkProxy()
    expect(useNetworkProxy.getState().loadError).toBe('Не удалось прочитать адрес.')
    call.mockResolvedValueOnce({ ...config, restartRequired: false })
    await saveNetworkProxy(config)
    expect(useNetworkProxy.getState().loadError).toBeUndefined()
  })

  it('tests unsaved addresses without applying them and switches only after successful save', async () => {
    const results = [{ service: 'sc', latencyMs: 42, error: null }]
    call.mockResolvedValueOnce(results)
    await expect(testNetworkProxy(config)).resolves.toEqual(results)
    expect(call).toHaveBeenCalledWith('proxy_test', { config })
    expect(useNetworkProxy.getState()).toEqual(initial)
    call.mockRejectedValueOnce('Ошибка сохранения')
    await expect(saveNetworkProxy(config)).rejects.toBeDefined()
    expect(useNetworkProxy.getState()).toEqual(initial)
    call.mockResolvedValueOnce({ ...config, restartRequired: true })
    await saveNetworkProxy(config)
    expect(call).toHaveBeenCalledWith('proxy_set_config', { config })
    expect(useNetworkProxy.getState()).toEqual({ mode: 'custom', services: initial.services, restartRequired: true, revision: 1 })
  })

  it('keeps plain proxy addresses readable and masks only addresses containing credentials', () => {
    const plainHtml = renderToStaticMarkup(createElement(ProxyAddress, {
      label: 'Адрес прокси',
      placeholder: 'socks5://127.0.0.1:10808',
      value: 'socks5://127.0.0.1:10808',
      invalid: false,
      disabled: false,
      maskEpoch: 0,
      onChange: () => {},
    }))
    expect(plainHtml).toContain('type="text"')
    expect(plainHtml).not.toContain('type="password"')

    const authedHtml = renderToStaticMarkup(createElement(ProxyAddress, {
      label: 'Адрес прокси',
      placeholder: 'socks5://127.0.0.1:10808',
      value: 'http://user:pass@127.0.0.1:8080',
      invalid: false,
      disabled: false,
      maskEpoch: 1,
      onChange: () => {},
    }))
    expect(authedHtml).toContain('type="password"')
  })
})
