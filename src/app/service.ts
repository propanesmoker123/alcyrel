import { create } from 'zustand'
import { EV } from '../lib/events'
import { loadJSON, saveJSON } from '../lib/persist'
import { invoke, isTauri, listen } from '../lib/tauri'
import { useScSession, type ScPhase } from '../sc/session'
import { useSpotifySession, type SpotifyPhase } from '../spotify/session'
import { useYtSession } from '../youtube/session'
import type { YtPhase } from '../youtube/types'
import type { ServiceId } from '../vk/models'
import { routeService, useRouter, type Route } from './router'

export interface ServiceInfo {
  id: ServiceId
  name: string
  /** the brand colour: the rail's ring, the sidebar's mark (never the app's accent) */
  color: string
  home: Route
}

/** The rail, top to bottom. */
export const SERVICES: ServiceInfo[] = [
  { id: 'vk', name: 'VK Музыка', color: '#0077ff', home: { name: 'home' } },
  { id: 'sc', name: 'SoundCloud', color: '#ff5500', home: { name: 'sc-home' } },
  { id: 'spotify', name: 'Spotify', color: '#1ed760', home: { name: 'spotify' } },
  { id: 'youtube', name: 'YouTube', color: '#ff0033', home: { name: 'yt-home' } },
]

export const serviceInfo = (id: ServiceId): ServiceInfo => SERVICES.find((s) => s.id === id) ?? SERVICES[0]

/** Whose name and picture the sidebar shows: the account of the service picked on the rail. */
export function accountFor(
  service: ServiceId,
  vk: { name: string; photo?: string } | null,
  sc: { name: string; avatar?: string | null } | null,
  sp?: { name: string; avatar?: string | null } | null,
  yt?: { name: string; avatar?: string | null } | null,
): { name: string; photo?: string } | null {
  if (service === 'sc') return { name: sc?.name || 'SoundCloud', photo: sc?.avatar ?? undefined }
  if (service === 'spotify') return { name: sp?.name || 'Spotify', photo: sp?.avatar ?? undefined }
  if (service === 'youtube') return { name: yt?.name || 'YouTube', photo: yt?.avatar ?? undefined }
  return vk ? { name: vk.name, photo: vk.photo } : null
}

/** The page each service was last on: picking it again goes back there. */
const lastRoute = new Map<ServiceId, Route>()

interface ServiceState {
  /** follows the pages: going to a SoundCloud page selects SoundCloud */
  current: ServiceId
  select(id: ServiceId): void
}

export const useService = create<ServiceState>(() => ({
  current: 'vk',
  select(id) {
    useRouter.getState().push(lastRoute.get(id) ?? serviceInfo(id).home)
  },
}))

/**
 * Whether the app opens on `s` next time: SoundCloud and Spotify only once signed in (a curious
 * tap must not leave someone who uses VK alone on another service's sign-in page at every start).
 */
export function remembers(
  s: ServiceId,
  scPhase: ScPhase,
  spotifyPhase: SpotifyPhase = 'checking',
  ytPhase: YtPhase = 'signed-out',
): boolean {
  if (s === 'sc') return scPhase === 'signed-in'
  if (s === 'spotify') return spotifyPhase === 'signed-in'
  if (s === 'youtube') return ytPhase === 'signed-in'
  return true
}

let savedService: ServiceId | null = null

function remember(service: ServiceId) {
  if (savedService === service) return
  savedService = service
  void saveJSON('service', service)
}

function authChanged(service: 'sc' | 'spotify' | 'youtube', phase: ScPhase | SpotifyPhase | YtPhase) {
  if (phase === 'signed-in' && useService.getState().current === service) remember(service)
  if (phase === 'signed-out' && savedService === service) remember('vk')
}

function follow(r: Route) {
  const s = routeService(r)
  if (!s) return
  lastRoute.set(s, r)
  if (useService.getState().current === s) return
  useService.setState({ current: s })
  if (remembers(s, useScSession.getState().phase, useSpotifySession.getState().phase, useYtSession.getState().phase)) {
    remember(s)
  }
}

let following = false

/** Routes back to the service whose browser authorization just returned, preserving Settings. */
export function handleAuthReturned(service?: ServiceId | null): boolean {
  if (service !== 'vk' && service !== 'sc' && service !== 'spotify' && service !== 'youtube') return false
  const currentRoute = useRouter.getState().route
  if (currentRoute.name === 'settings') return true
  if (routeService(currentRoute) === service) return true
  useService.getState().select(service)
  return true
}

/** Opens where the person left off and keeps the rail in step with the pages. */
export async function initService() {
  if (following) return
  const saved = await loadJSON<ServiceId>('service')
  if (following) return
  following = true
  savedService = saved
  useRouter.subscribe((st, prev) => st.route !== prev.route && follow(st.route))
  useScSession.subscribe((st, prev) => {
    if (st.phase !== prev.phase) authChanged('sc', st.phase)
  })
  useSpotifySession.subscribe((st, prev) => {
    if (st.phase !== prev.phase) authChanged('spotify', st.phase)
  })
  useYtSession.subscribe((st, prev) => {
    if (st.phase !== prev.phase) authChanged('youtube', st.phase)
  })
  let liveReturned = false
  let coldReturned: ServiceId | null = null
  if (isTauri()) {
    await listen<{ service?: ServiceId | null }>(EV.authReturned, (e) => {
      if (handleAuthReturned(e.payload?.service)) liveReturned = true
    }).catch(() => {})
    const returned = await invoke<ServiceId | null>('deep_link_take_return').catch(() => null)
    if (returned === 'vk' || returned === 'sc' || returned === 'spotify' || returned === 'youtube') {
      coldReturned = returned
    }
  }
  if (liveReturned) return
  const initial =
    coldReturned ?? (saved === 'sc' || saved === 'spotify' || saved === 'youtube' ? saved : null)
  if (initial) {
    useService.setState({ current: initial })
    useRouter.getState().replace(serviceInfo(initial).home)
  }
}
