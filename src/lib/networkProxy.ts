import { create } from 'zustand'
import type { ServiceId } from '../vk/models'
import { invoke, isTauri } from './tauri'

interface Routing {
  mode: 'system' | 'custom'
  services: Record<ServiceId, boolean>
}

export interface ProxyConfig extends Routing {
  url: string
  overrides: Record<ServiceId, string>
}

export interface ProxyTestResult {
  service: ServiceId
  latencyMs: number | null
  error: string | null
}

type SavedConfig = ProxyConfig & { restartRequired: boolean; loadError?: string }

// Keep credentials in the settings form only, outside persistent settings and event payloads.
export const useNetworkProxy = create<Routing & { restartRequired: boolean; loadError?: string; revision: number }>(() => ({
  mode: 'system',
  services: { vk: false, sc: true, spotify: true, youtube: true },
  restartRequired: false,
  revision: 0,
}))

export function isProxyAddress(address: string): boolean {
  if (address.length > 1280 || /[\s\\\p{Cc}]/u.test(address)) return false
  // URL.port drops explicit :80 / :443. Check the original authority before URL normalization.
  const match = /^(https?|socks5h?):\/\/(?:([^@/?#]+)@)?(\[[^\]]+\]|[^:/@?#]+):(\d+)\/?$/i.exec(address)
  if (!match) return false
  const [, scheme, info, host, port] = match
  if (host.includes('%') || +port < 1 || +port > 65535) return false
  try {
    if (info) {
      const split = info.indexOf(':')
      if (split < 1) return false
      const user = decodeURIComponent(info.slice(0, split))
      const password = decodeURIComponent(info.slice(split + 1))
      if (!user || !password || /\p{Cc}/u.test(user + password)) return false
      if (/^socks/i.test(scheme)) {
        const encoder = new TextEncoder()
        if (encoder.encode(user).length > 255 || encoder.encode(password).length > 255) return false
      } else if (user.includes(':')) return false
    }
    // Use the same IDNA and numeric host parser for SOCKS and HTTP.
    const hostname = new URL('http://' + host).hostname.replace(/\.+$/, '')
    if (hostname.startsWith('[')) return true
    return hostname.length <= 253 && hostname.split('.').every(part =>
      /^[a-z0-9-]{1,63}$/i.test(part) && !part.startsWith('-') && !part.endsWith('-'))
  } catch {
    return false
  }
}

export function proxyIssue(config: ProxyConfig): 'url' | ServiceId | null {
  if (config.url && !isProxyAddress(config.url)) return 'url'
  for (const id of Object.keys(config.services) as ServiceId[]) {
    const override = config.overrides[id]
    if (override && !isProxyAddress(override)) return id
    if (config.mode === 'custom' && config.services[id] && !override && !config.url) return 'url'
  }
  return null
}

function applyRouting({ mode, services, restartRequired, loadError }: SavedConfig, bumpRevision = false) {
  const saved = useNetworkProxy.getState()
  if (!bumpRevision && mode === saved.mode && restartRequired === saved.restartRequired && loadError === saved.loadError &&
    (Object.keys(services) as ServiceId[]).every(id => services[id] === saved.services[id])) return
  useNetworkProxy.setState({
    mode,
    services,
    restartRequired,
    loadError,
    revision: bumpRevision ? saved.revision + 1 : saved.revision,
  })
}

export async function readProxyConfig(): Promise<ProxyConfig> {
  const saved = await invoke<SavedConfig>('proxy_get_config')
  const { mode, services, url, overrides } = saved
  applyRouting(saved)
  return { mode, services, url, overrides }
}

export async function initNetworkProxy() {
  // Only the settings tab needs the actual proxy addresses.
  if (isTauri()) await invoke<SavedConfig>('proxy_get_config', { routingOnly: true }).then(applyRouting).catch(() => {})
}

export async function saveNetworkProxy(config: ProxyConfig): Promise<void> {
  if (proxyIssue(config)) throw new Error('Проверьте адрес прокси.')
  const saved = await invoke<SavedConfig>('proxy_set_config', { config })
  applyRouting(saved, true)
}

export async function testNetworkProxy(config: ProxyConfig): Promise<ProxyTestResult[]> {
  if (proxyIssue(config)) throw new Error('Проверьте адрес прокси.')
  return invoke<ProxyTestResult[]>('proxy_test', { config })
}
