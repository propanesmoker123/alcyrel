import { create } from 'zustand'
import { queryClient } from '../app/queryClient'
import { serviceInfo } from '../app/service'
import { useSession } from '../app/session'
import { toast } from '../app/toast'
import { loadJSON, saveJSON } from '../lib/persist'
import { invoke, isTauri, listen } from '../lib/tauri'
import { useScSession } from '../sc/session'
import { useSpotifySession } from '../spotify/session'
import type { ServiceId } from '../vk/models'
import { useYtSession } from '../youtube/session'

export interface PlatformPairOutcome {
  platform: ServiceId
  status: 'connected' | 'not-signed-in' | 'error'
  accountName?: string | null
  error?: string | null
}

interface PairBatchPayload {
  results: PlatformPairOutcome[]
}

const ALL_PLATFORMS: readonly ServiceId[] = ['youtube', 'vk', 'spotify', 'sc']
const PROMPT_STORAGE_KEY = 'alcyrel-bridge-prompt-v2'
export const CHROME_WEB_STORE_ID = 'jlpjgmlhbphfaicpehpkeonpemkkdjih'
export const CHROME_WEB_STORE_URL = `https://chromewebstore.google.com/detail/${CHROME_WEB_STORE_ID}`

export interface BridgePromptPersisted {
  dontShowAgain: boolean
  extensionConnected: boolean
}

export function shouldAutoShowBridgePrompt(opts: {
  dontShowAgain: boolean
  extensionConnected: boolean
  ytSignedIn: boolean
  isDemo: boolean
}): boolean {
  return !opts.dontShowAgain && !opts.extensionConnected && !opts.ytSignedIn && !opts.isDemo
}

export function isPlatformSignedIn(id: ServiceId): boolean {
  if (id === 'youtube') return useYtSession.getState().phase === 'signed-in'
  if (id === 'vk') return useSession.getState().phase === 'ready'
  if (id === 'spotify') {
    const sp = useSpotifySession.getState()
    return sp.phase === 'signed-in' && !sp.regionBlocked
  }
  return useScSession.getState().phase === 'signed-in'
}

export function connectedPlatformsInAlcyrel(): ServiceId[] {
  return ALL_PLATFORMS.filter(isPlatformSignedIn)
}

export function defaultSelectedPlatforms(focusService?: ServiceId): Record<ServiceId, boolean> {
  return {
    youtube: focusService === 'youtube' || !isPlatformSignedIn('youtube'),
    vk: focusService === 'vk' || !isPlatformSignedIn('vk'),
    spotify: focusService === 'spotify' || !isPlatformSignedIn('spotify'),
    sc: focusService === 'sc' || !isPlatformSignedIn('sc'),
  }
}

/** Platforms requested when signing into YouTube: `youtube` + only currently signed-out platforms in Alcyrel. */
export function platformsForYouTubeSignIn(): ServiceId[] {
  const extras = (['vk', 'spotify', 'sc'] as const).filter((id) => !isPlatformSignedIn(id))
  return ['youtube', ...extras]
}

export interface ExtensionBridgeStore {
  ready: boolean
  modalOpen: boolean
  dontShowAgain: boolean
  extensionConnected: boolean
  selected: Record<ServiceId, boolean>
  userToggled: Partial<Record<ServiceId, boolean>>
  pairing: boolean
  outcomes: Partial<Record<ServiceId, PlatformPairOutcome>>
  error: string | null

  openModal(focusService?: ServiceId): void
  closeModal(markDontShowAgain?: boolean): void
  setDontShowAgain(next: boolean): void
  togglePlatform(id: ServiceId): void
  openWebStore(): Promise<void>
  startPairing(platformsOverride?: ServiceId[]): Promise<void>
  signInYouTube(): Promise<void>
  syncFromBrowser(): Promise<void>
  cancelPairing(): Promise<void>
  openPlatformSite(id: ServiceId): Promise<void>
}

const SITE_URLS: Record<ServiceId, string> = {
  youtube: 'https://www.youtube.com/',
  vk: 'https://vk.ru/',
  spotify: 'https://open.spotify.com/',
  sc: 'https://soundcloud.com/',
}

function readLocalPromptFallback(): BridgePromptPersisted {
  try {
    if (typeof localStorage === 'undefined') return { dontShowAgain: false, extensionConnected: false }
    const raw = localStorage.getItem(PROMPT_STORAGE_KEY)
    if (!raw) return { dontShowAgain: false, extensionConnected: false }
    const parsed = JSON.parse(raw) as Partial<BridgePromptPersisted>
    return {
      dontShowAgain: Boolean(parsed.dontShowAgain),
      extensionConnected: Boolean(parsed.extensionConnected),
    }
  } catch {
    return { dontShowAgain: false, extensionConnected: false }
  }
}

function persistPromptState(state: BridgePromptPersisted): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PROMPT_STORAGE_KEY, JSON.stringify(state))
    }
  } catch {
    /* ignore */
  }
  void saveJSON(PROMPT_STORAGE_KEY, state)
}

function isVkQueryKey(queryKey: readonly unknown[]): boolean {
  const k = String(queryKey[0] ?? '')
  return !k.startsWith('sc-') && !k.startsWith('sp-') && !k.startsWith('yt-') && k !== 'wallpapers' && k !== 'lyrics'
}

export function applyPairBatchResults(results: PlatformPairOutcome[]): void {
  const map: Partial<Record<ServiceId, PlatformPairOutcome>> = {}
  const connected: ServiceId[] = []
  for (const item of results) {
    map[item.platform] = item
    if (item.status === 'connected') connected.push(item.platform)
  }

  let nextError: string | null = null
  if (connected.length === 0) {
    const errored = map.youtube?.status === 'error' ? map.youtube : results.find((r) => r.status === 'error')
    if (errored?.error) nextError = errored.error
  }

  useExtensionBridge.setState((st) => {
    const nextSelected = { ...st.selected }
    for (const id of connected) nextSelected[id] = false
    return {
      outcomes: map,
      pairing: false,
      error: nextError,
      selected: nextSelected,
      ...(connected.length > 0 ? { extensionConnected: true, modalOpen: false } : {}),
    }
  })

  if (map.youtube?.status === 'connected') {
    void useYtSession.getState().refresh()
    void queryClient.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith('yt-') })
  }
  if (map.spotify?.status === 'connected') {
    void useSpotifySession.getState().refresh(true, true)
    void queryClient.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith('sp-') })
  }
  if (map.vk?.status === 'connected') {
    void useSession.getState().refresh()
    void queryClient.invalidateQueries({ predicate: (q) => isVkQueryKey(q.queryKey) })
  }
  if (map.sc?.status === 'connected') {
    void useScSession.getState().refresh()
    void queryClient.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith('sc-') })
  }

  if (connected.length > 0) {
    persistPromptState({
      dontShowAgain: useExtensionBridge.getState().dontShowAgain,
      extensionConnected: true,
    })
    const names = connected.map((id) => serviceInfo(id).name).join(', ')
    toast(`Подключено: ${names}`, 'added')
    const partialError = results.find((r) => r.status === 'error' && r.error)
    if (partialError?.error) {
      toast(partialError.error, 'error')
    }
  }
}

const initialPersisted = readLocalPromptFallback()

export const useExtensionBridge = create<ExtensionBridgeStore>((set, get) => ({
  ready: false,
  modalOpen: false,
  dontShowAgain: initialPersisted.dontShowAgain,
  extensionConnected: initialPersisted.extensionConnected,
  selected: defaultSelectedPlatforms(),
  userToggled: {},
  pairing: false,
  outcomes: {},
  error: null,

  openModal(focusService) {
    set({
      modalOpen: true,
      error: null,
      userToggled: focusService ? { [focusService]: true } : {},
      selected: defaultSelectedPlatforms(focusService),
    })
  },

  setDontShowAgain(next) {
    set({ dontShowAgain: next })
    persistPromptState({ dontShowAgain: next, extensionConnected: get().extensionConnected })
  },

  closeModal(markDontShowAgain) {
    if (markDontShowAgain !== undefined) {
      set({ modalOpen: false, dontShowAgain: markDontShowAgain })
      persistPromptState({ dontShowAgain: markDontShowAgain, extensionConnected: get().extensionConnected })
      return
    }
    set({ modalOpen: false })
  },

  togglePlatform(id) {
    set((st) => ({
      selected: { ...st.selected, [id]: !st.selected[id] },
      userToggled: { ...st.userToggled, [id]: true },
      error: null,
    }))
  },

  async openWebStore() {
    set({ error: null })
    if (isTauri()) {
      try {
        const opener = await import('@tauri-apps/plugin-opener')
        await opener.openUrl(CHROME_WEB_STORE_URL)
        return
      } catch {
        /* fallback */
      }
    }
    if (typeof window !== 'undefined') {
      window.open(CHROME_WEB_STORE_URL, '_blank', 'noopener,noreferrer')
    }
  },

  async startPairing(platformsOverride) {
    const chosen = platformsOverride
      ? ALL_PLATFORMS.filter((id) => platformsOverride.includes(id))
      : ALL_PLATFORMS.filter((k) => get().selected[k])
    if (!chosen.length) {
      set({ error: 'Выберите хотя бы одну площадку' })
      return
    }
    const alreadyConnected = connectedPlatformsInAlcyrel().filter((id) => !chosen.includes(id))
    set({ error: null, outcomes: {} })
    if (!isTauri()) {
      set({ error: 'Доступно в настольном приложении Alcyrel' })
      return
    }
    try {
      set({ pairing: true })
      await invoke('extension_bridge_pair_start', {
        platforms: chosen,
        alreadyConnected,
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      set({ pairing: false, error: msg || 'Не удалось начать подключение' })
    }
  },

  async signInYouTube() {
    await get().startPairing(platformsForYouTubeSignIn())
  },

  async syncFromBrowser() {
    const signedOut = ALL_PLATFORMS.filter((id) => !isPlatformSignedIn(id))
    if (signedOut.length === 0) {
      get().openModal()
      return
    }
    await get().startPairing(signedOut)
  },

  async cancelPairing() {
    if (isTauri()) {
      await invoke('extension_bridge_pair_cancel').catch(() => {})
    }
    set({ pairing: false })
  },

  async openPlatformSite(id) {
    const url = SITE_URLS[id]
    if (isTauri()) {
      try {
        const opener = await import('@tauri-apps/plugin-opener')
        await opener.openUrl(url)
        return
      } catch {
        /* fallback */
      }
    }
    if (typeof window !== 'undefined') {
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  },
}))

function syncUntoggledWithLiveSessions() {
  const st = useExtensionBridge.getState()
  let changed = false
  const next = { ...st.selected }
  for (const id of ALL_PLATFORMS) {
    if (st.userToggled[id]) continue
    const want = !isPlatformSignedIn(id)
    if (next[id] !== want) {
      next[id] = want
      changed = true
    }
  }
  if (changed) {
    useExtensionBridge.setState({ selected: next })
  }
}

let storeSubscriptionsInstalled = false
function ensureSessionSubscriptions() {
  if (storeSubscriptionsInstalled) return
  storeSubscriptionsInstalled = true
  useYtSession.subscribe(syncUntoggledWithLiveSessions)
  useSession.subscribe(syncUntoggledWithLiveSessions)
  useSpotifySession.subscribe(syncUntoggledWithLiveSessions)
  useScSession.subscribe(syncUntoggledWithLiveSessions)
}
ensureSessionSubscriptions()

let initialized = false

export async function initExtensionBridge(): Promise<void> {
  if (initialized) return
  initialized = true
  ensureSessionSubscriptions()

  const saved = await loadJSON<BridgePromptPersisted>(PROMPT_STORAGE_KEY)
  const local = readLocalPromptFallback()
  const dontShowAgain = Boolean(saved?.dontShowAgain || local.dontShowAgain)
  const extensionConnected = Boolean(saved?.extensionConnected || local.extensionConnected)

  if (isTauri()) {
    await listen<{ pairing?: boolean }>('extension:pair-state', (ev) => {
      useExtensionBridge.setState({ pairing: Boolean(ev.payload?.pairing) })
    }).catch(() => {})

    await listen<PairBatchPayload>('extension:pair-result', (ev) => {
      applyPairBatchResults(ev.payload?.results ?? [])
    }).catch(() => {})

    void invoke<{ pairing: boolean; dir: string }>('extension_bridge_status')
      .then((st) => {
        useExtensionBridge.setState({ pairing: st.pairing })
      })
      .catch(() => {})
  }

  const isDemo = typeof window !== 'undefined' && window.location.hash.startsWith('#demo')
  useExtensionBridge.setState({
    ready: true,
    selected: defaultSelectedPlatforms(),
    userToggled: {},
    dontShowAgain,
    extensionConnected,
    modalOpen: false,
  })

  if (dontShowAgain || extensionConnected || isDemo) return

  const decideStartupPrompt = () => {
    const ytPhase = useYtSession.getState().phase
    if (ytPhase === 'checking') return false
    if (ytPhase === 'signed-in') {
      useExtensionBridge.setState({ extensionConnected: true })
      persistPromptState({ dontShowAgain, extensionConnected: true })
      return true
    }
    const open = shouldAutoShowBridgePrompt({
      dontShowAgain: useExtensionBridge.getState().dontShowAgain,
      extensionConnected: useExtensionBridge.getState().extensionConnected,
      ytSignedIn: false,
      isDemo,
    })
    if (open) {
      useExtensionBridge.setState({ modalOpen: true, selected: defaultSelectedPlatforms() })
    }
    return true
  }

  if (!decideStartupPrompt()) {
    const unsub = useYtSession.subscribe(() => {
      if (decideStartupPrompt()) unsub()
    })
  }
}
