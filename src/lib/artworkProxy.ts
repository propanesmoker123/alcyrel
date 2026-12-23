import type { ServiceId } from '../vk/models'
import { useNetworkProxy } from './networkProxy'

// Keep in sync with proxy::origin_for. The native endpoint validates again, including redirects.
const artworkHosts: Record<ServiceId, string[]> = {
  vk: [
    'vk.ru', 'vk.com', 'vk.me', 'vkuseraudio.ru', 'vkuseraudio.net', 'vkuseraudio.com',
    'vkuserphoto.ru', 'vkuserphoto.net', 'vkuserphoto.com', 'userapi.com', 'vk-cdn.net',
    'vk-cdn.me', 'vkuser.net', 'mycdn.me', 'okcdn.ru',
  ],
  sc: ['sndcdn.com', 'soundcloud.cloud'],
  spotify: ['scdn.co', 'spotifycdn.com'],
  youtube: ['ytimg.com', 'ggpht.com', 'googleusercontent.com', 'googlevideo.com'],
}

type Routing = ReturnType<typeof useNetworkProxy.getState>

export function resolveArtworkSrc(url: string, routing?: Routing): string
export function resolveArtworkSrc(url?: string, routing?: Routing): string | undefined
export function resolveArtworkSrc(url?: string, routing = useNetworkProxy.getState()) {
  if (!url || routing.mode !== 'custom') return url
  // Match a plain HTTPS authority only, excluding even empty userinfo or explicit default ports.
  const host = /^https:\/\/([a-z0-9.-]+)(?:[/?#]|$)/i.exec(url)?.[1].toLowerCase()
  if (!host) return url
  for (const id of Object.keys(artworkHosts) as ServiceId[]) {
    if (routing.services[id] && artworkHosts[id].some(domain => host === domain || host.endsWith('.' + domain))) {
      return 'http://ytstream.localhost/img?u=' + encodeURIComponent(url)
    }
  }
  return url
}

export function useArtworkSrc(url?: string | null) {
  return useNetworkProxy(state => resolveArtworkSrc(url ?? undefined, state))
}
