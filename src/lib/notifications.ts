import { create } from 'zustand'
import { journal } from './journal'
import { loadJSON, saveJSON } from './persist'
import { invoke, isTauri } from './tauri'
import { useUpdates } from './updates'
import { compareSemver, releaseVersion } from './releaseVersion'
import { useSheet } from '../app/sheetStore'
import { toast } from '../app/toast'

export interface RelayReply {
  id: string
  reportId: string
  reportMessage: string
  kind: string
  message: string
  createdAt: number
}

export interface RelayAnnouncement {
  id: string
  title: string
  message: string
  createdAt: number
}

export interface ReleaseNote {
  version: string
  title: string
  notes: string
  publishedAt: string
  url: string
}

export interface SubmittedReport {
  id: string
  kind: string
  preview: string
  createdAt: number
}

export interface NotificationsPayload {
  currentVersion: string
  inboxOk: boolean
  releasesOk: boolean
  replies: RelayReply[]
  announcements: RelayAnnouncement[]
  releases: ReleaseNote[]
  sentReports: SubmittedReport[]
}

export type NotificationItem =
  | {
      kind: 'reply'
      itemId: string
      sortAt: number
      reply: RelayReply
    }
  | {
      kind: 'announcement'
      itemId: string
      sortAt: number
      announcement: RelayAnnouncement
    }
  | {
      kind: 'release'
      itemId: string
      sortAt: number
      release: ReleaseNote
      isAvailable: boolean
      isCurrent: boolean
      synthetic?: boolean
    }

export type NotificationTab = 'replies' | 'updates'

export function notificationTab(item: NotificationItem): NotificationTab {
  return item.kind === 'reply' ? 'replies' : 'updates'
}

export function unreadByTab(items: NotificationItem[], seenIds: string[]) {
  const seen = new Set(seenIds)
  const counts = { replies: 0, updates: 0 }
  for (const item of items) {
    if (!seen.has(item.itemId)) counts[notificationTab(item)]++
  }
  return counts
}

interface PersistedReadState {
  seeded?: boolean
  seenIds?: string[]
}

const READ_STORE_NAME = 'notifications-read'
const POLL_EVERY_MS = 5 * 60_000
const MIN_FOCUS_GAP_MS = 60_000
const MAX_SEEN_IDS = 200

export { compareSemver }

function canonicalId(id: string): string {
  if (!id.startsWith('rel:')) return id
  const version = releaseVersion(id.slice(4))
  return version ? 'rel:' + version : id
}

export function buildFeedItems(
  payload: Pick<NotificationsPayload, 'currentVersion' | 'replies' | 'announcements' | 'releases'>,
  updateState?: { phase: string; version?: string; notes?: string },
): NotificationItem[] {
  const out: NotificationItem[] = []

  for (const reply of payload.replies) {
    out.push({
      kind: 'reply',
      itemId: `reply:${reply.id}`,
      sortAt: reply.createdAt || 0,
      reply,
    })
  }

  for (const announcement of payload.announcements) {
    out.push({
      kind: 'announcement',
      itemId: `ann:${announcement.id}`,
      sortAt: announcement.createdAt || 0,
      announcement,
    })
  }

  const candidate =
    updateState?.phase === 'available' ||
    updateState?.phase === 'downloading' ||
    (updateState?.phase === 'error' && Boolean(updateState.version))
      ? releaseVersion(updateState.version)
      : null
  const availVer = candidate && compareSemver(candidate, payload.currentVersion) > 0 ? candidate : null
  // GitHub history may contain old product names and multiple tags for a single release.
  // Only the native updater decides whether an item can actually be installed.
  const releases = new Map<string, ReleaseNote>()
  for (const note of payload.releases) {
    const version = releaseVersion(note.version)
    if (!version) continue
    const previous = releases.get(version)
    if (!previous || (!previous.notes && note.notes)) releases.set(version, { ...note, version })
  }
  const synthetic = availVer && !releases.has(availVer)
  if (availVer && synthetic) {
    releases.set(availVer, {
      version: availVer,
      title: 'Alcyrel ' + availVer,
      notes: updateState?.notes?.trim() ?? '',
      publishedAt: new Date().toISOString(),
      url: '',
    })
  }

  for (const [version, release] of releases) {
    const parsedTime = release.publishedAt ? Date.parse(release.publishedAt) : 0
    out.push({
      kind: 'release',
      itemId: 'rel:' + version,
      sortAt: Number.isFinite(parsedTime) ? parsedTime : 0,
      release,
      isAvailable: version === availVer,
      isCurrent: compareSemver(version, payload.currentVersion) === 0,
      synthetic: Boolean(synthetic && version === availVer),
    })
  }

  // Monotonic per-item score ensures strict weak ordering while floating recent replies and available updates to the top.
  const BOOST_MS = 7 * 86_400_000
  const score = (x: NotificationItem) => {
    if (x.kind === 'reply') return x.sortAt + BOOST_MS * 2
    if (x.kind === 'release' && x.isAvailable) return x.sortAt + BOOST_MS
    return x.sortAt
  }
  return out.sort((a, b) => score(b) - score(a) || b.sortAt - a.sortAt || a.itemId.localeCompare(b.itemId))
}

export function seedInitialSeenIds(currentVersion: string, items: NotificationItem[], existingSeen: string[]): string[] {
  const seen = new Set(existingSeen.map(canonicalId))
  for (const item of items) {
    if (item.kind === 'release' && compareSemver(item.release.version, currentVersion) < 0) {
      seen.add(item.itemId)
    }
  }
  return [...seen].slice(-MAX_SEEN_IDS)
}

export function unreadNotificationCount(items: NotificationItem[], seenIds: string[]): number {
  const { replies, updates } = unreadByTab(items, seenIds)
  return replies + updates
}

export interface NotificationsStore {
  currentVersion: string
  items: NotificationItem[]
  sentReports: SubmittedReport[]
  seenIds: string[]
  highlightedIds: string[]
  seeded: boolean
  hydrated: boolean
  loading: boolean
  error: string
  inboxOk: boolean
  releasesOk: boolean
  lastCheckedAt: number | null
  hydrate(): Promise<void>
  refresh(silent?: boolean): Promise<void>
  markTabRead(tab: NotificationTab): Promise<void>
  markSeen(itemId: string): Promise<void>
  openSheet(initialTab?: NotificationTab): void
}

// Persist in the same order as UI actions. A slow initial save must not overwrite a later dismissal.
let readQueue = Promise.resolve()
function persistRead(seenIds: string[], seeded = true): Promise<void> {
  const snapshot = { seeded, seenIds: seenIds.slice(-MAX_SEEN_IDS) } satisfies PersistedReadState
  readQueue = readQueue.catch(() => {}).then(() => saveJSON(READ_STORE_NAME, snapshot))
  return readQueue
}

let inflightRefresh: Promise<void> | null = null
let hydration: Promise<void> | null = null

export const useNotifications = create<NotificationsStore>((set, get) => ({
  currentVersion: '',
  items: [],
  sentReports: [],
  seenIds: [],
  highlightedIds: [],
  seeded: false,
  hydrated: false,
  loading: false,
  error: '',
  inboxOk: false,
  releasesOk: false,
  lastCheckedAt: null,

  async hydrate() {
    if (get().hydrated) return
    if (hydration) return hydration
    hydration = (async () => {
      const saved = await loadJSON<PersistedReadState>(READ_STORE_NAME)
      const ids = Array.isArray(saved?.seenIds) ? saved.seenIds.filter((s) => typeof s === 'string') : []
      const seenIds = [...new Set(ids.map(canonicalId))].slice(-MAX_SEEN_IDS)
      set({ seenIds, seeded: saved?.seeded === true, hydrated: true })
    })().finally(() => { hydration = null })
    return hydration
  },

  async refresh(silent = false) {
    if (!isTauri()) return
    if (inflightRefresh) return inflightRefresh

    inflightRefresh = (async () => {
      await get().hydrate()
      if (!silent || !get().items.length) {
        set({ loading: true, error: '' })
      }
      try {
        const prevReplyIds = new Set(
          get()
            .items.filter((x): x is Extract<NotificationItem, { kind: 'reply' }> => x.kind === 'reply')
            .map((x) => x.itemId),
        )

        const payload = await invoke<NotificationsPayload>('fetch_notifications')
        const updater = useUpdates.getState()
        const items = buildFeedItems(payload, {
          phase: updater.phase,
          version: updater.version,
          notes: updater.notes,
        })

        let seenIds = get().seenIds
        const initial = !get().seeded
        if (initial) {
          seenIds = seedInitialSeenIds(payload.currentVersion, items, seenIds)
        }

        const sheetOpen = useSheet.getState().sheet?.kind === 'notifications'

        const hadInitial = get().lastCheckedAt !== null
        const newlyArrivedReply =
          hadInitial &&
          !sheetOpen &&
          items.some(
            (x) => x.kind === 'reply' && !prevReplyIds.has(x.itemId) && !seenIds.includes(x.itemId),
          )

        set({
          currentVersion: payload.currentVersion,
          items,
          sentReports: payload.sentReports,
          seenIds,
          seeded: true,
          loading: false,
          inboxOk: payload.inboxOk,
          releasesOk: payload.releasesOk,
          lastCheckedAt: Date.now(),
          error: !payload.inboxOk && !payload.releasesOk && !items.length ? 'Не удалось загрузить уведомления' : '',
        })

        if (initial) await persistRead(seenIds)
        if (newlyArrivedReply) {
          toast('Ответ от разработчика в Alcyrel', 'info', {
            label: 'Открыть',
            run: () => get().openSheet('replies'),
          })
        }
      } catch (e) {
        journal('notifications', `refresh failed: ${String(e)}`)
        set({
          loading: false,
          error: get().items.length ? '' : 'Не удалось загрузить уведомления',
        })
      } finally {
        inflightRefresh = null
      }
    })()

    return inflightRefresh
  },

  async markTabRead(tab) {
    // Take the snapshot before hydration: a later refresh can add items that
    // have not yet been rendered, or the listener may have switched tabs.
    const ids = get().items.filter(item => notificationTab(item) === tab).map(item => item.itemId)
    if (ids.length && !get().hydrated) await get().hydrate()
    const { seenIds, highlightedIds } = get()
    const unseen = ids.filter(id => !seenIds.includes(id))
    // Preserve the highlight during refresh, never after leaving this tab.
    const retained = highlightedIds.filter(id => ids.includes(id))
    if (!unseen.length) {
      if (retained.length !== highlightedIds.length) set({ highlightedIds: retained })
      return
    }
    const next = [...new Set([...seenIds, ...unseen])].slice(-MAX_SEEN_IDS)
    set({ seenIds: next, highlightedIds: [...retained, ...unseen], seeded: true })
    await persistRead(next)
  },

  async markSeen(itemId: string) {
    itemId = canonicalId(itemId)
    if (!get().hydrated) await get().hydrate()
    const cur = get().seenIds
    if (cur.includes(itemId) && get().seeded) return
    const next = [...new Set([...cur, itemId])].slice(-MAX_SEEN_IDS)
    set({ seenIds: next, seeded: true })
    await persistRead(next, true)
  },

  openSheet(initialTab) {
    const { lastCheckedAt } = get()
    set({ highlightedIds: [] })
    useSheet.getState().open({ kind: 'notifications', initialTab })
    if (lastCheckedAt === null || Date.now() - lastCheckedAt > 20_000) {
      void get().refresh(true)
    }
  },
}))

/** Do not suppress installation from Settings or hide any unrelated notification. */
export async function dismissUpdateBanner() {
  const update = useUpdates.getState()
  if (update.phase !== 'available' || !update.version) return
  await Promise.all([update.dismiss(), useNotifications.getState().markSeen('rel:' + update.version)])
}

let checksStarted = false

export function startNotificationChecks() {
  if (!isTauri() || checksStarted) return
  checksStarted = true
  void useNotifications.getState().hydrate().then(() => useNotifications.getState().refresh(true))

  let lastAvailKey = ''
  useUpdates.subscribe((u) => {
    const offered = u.phase === 'available' || u.phase === 'downloading'
    const key = offered ? `${u.version ?? ''}:${u.notes ?? ''}` : ''
    if (key === lastAvailKey) return
    lastAvailKey = key
    const st = useNotifications.getState()
    if (!st.currentVersion) {
      void st.refresh(true)
      return
    }
    const items = buildFeedItems(
      {
        currentVersion: st.currentVersion,
        replies: st.items.filter((x): x is Extract<NotificationItem, { kind: 'reply' }> => x.kind === 'reply').map((x) => x.reply),
        announcements: st.items
          .filter((x): x is Extract<NotificationItem, { kind: 'announcement' }> => x.kind === 'announcement')
          .map((x) => x.announcement),
        releases: st.items
          .filter((x): x is Extract<NotificationItem, { kind: 'release' }> => x.kind === 'release' && !x.synthetic)
          .map((x) => x.release),
      },
      { phase: u.phase, version: u.version, notes: u.notes },
    )
    useNotifications.setState({ items })
  })

  const maybeRefresh = () => {
    const last = useNotifications.getState().lastCheckedAt
    if (last === null || Date.now() - last >= MIN_FOCUS_GAP_MS) {
      void useNotifications.getState().refresh(true)
    }
  }
  setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    void useNotifications.getState().refresh(true)
  }, POLL_EVERY_MS)
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && maybeRefresh())
  window.addEventListener('focus', maybeRefresh)
}

export function formatNotificationDate(msOrIso: number | string): string {
  const ts = typeof msOrIso === 'number' ? msOrIso : Date.parse(msOrIso)
  if (!Number.isFinite(ts) || ts <= 0) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return 'только что'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} мин назад`
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)} ч назад`
  try {
    return new Date(ts).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })
  } catch {
    return ''
  }
}
