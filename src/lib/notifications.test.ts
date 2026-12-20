import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Toast } from '../app/toast'

const h = vi.hoisted(() => ({
  storeData: new Map<string, unknown>(),
  invokeImpl: vi.fn(),
  toastCalls: [] as Array<Pick<Toast, 'text' | 'icon' | 'action'>>,
  sheetOpenCalls: [] as unknown[],
  sheetKind: null as string | null,
}))

vi.mock('./tauri', () => ({
  isTauri: () => true,
  invoke: (...args: unknown[]) => h.invokeImpl(...args),
}))

vi.mock('./persist', () => ({
  loadJSON: async (name: string) => (h.storeData.get(name) ?? null),
  saveJSON: async (name: string, data: unknown) => {
    h.storeData.set(name, data)
  },
}))

vi.mock('../app/toast', () => ({
  toast: (text: string, icon: Toast['icon'], action?: Toast['action']) => {
    h.toastCalls.push({ text, icon, action })
  },
}))

vi.mock('../app/sheetStore', () => ({
  useSheet: {
    getState: () => ({
      sheet: h.sheetKind ? { kind: h.sheetKind } : null,
      open: (req: { kind: string }) => {
        h.sheetKind = req.kind
        h.sheetOpenCalls.push(req)
      },
    }),
  },
}))

import {
  buildFeedItems,
  compareSemver,
  seedInitialSeenIds,
  unreadByTab,
  unreadNotificationCount,
  useNotifications,
} from './notifications'

describe('notifications store and feed helpers', () => {
  beforeEach(() => {
    h.storeData.clear()
    h.invokeImpl.mockReset()
    h.toastCalls.length = 0
    h.sheetOpenCalls.length = 0
    h.sheetKind = null
    useNotifications.setState({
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
    })
  })

  it('compares semantic versions properly', () => {
    expect(compareSemver('0.3.7', '0.3.6')).toBe(1)
    expect(compareSemver('v0.3.7', '0.3.7')).toBe(0)
    expect(compareSemver('0.3.5', '0.3.10')).toBe(-1)
  })

  it('seeds older releases as read on first run while keeping replies, announcements, and current/newer updates unread', () => {
    const items = buildFeedItems(
      {
        currentVersion: '0.3.7',
        replies: [
          { id: 'r1', reportId: 'rep1', reportMessage: 'Баг в Spotify', kind: 'bug', message: 'Починили!', createdAt: 2000 },
        ],
        announcements: [
          { id: 'a1', title: 'Сервис', message: 'Включили фикс', createdAt: 1900 },
        ],
        releases: [
          { version: '0.3.8', title: 'Nocturne 0.3.8', notes: 'Новое', publishedAt: '2026-11-18T10:00:00Z', url: '' },
          { version: '0.3.7', title: 'Nocturne 0.3.7', notes: 'Фикс', publishedAt: '2026-11-17T10:00:00Z', url: '' },
          { version: '0.3.6', title: 'Nocturne 0.3.6', notes: 'Старое', publishedAt: '2026-11-16T10:00:00Z', url: '' },
        ],
      },
      { phase: 'available', version: '0.3.8', notes: 'Новое' },
    )

    const seen = seedInitialSeenIds('0.3.7', items, [])
    expect(seen).toEqual(['rel:0.3.6'])
    expect(unreadNotificationCount(items, seen)).toBe(4) // r1, a1, 0.3.8, 0.3.7
  })

  it('keeps both counters independent until the corresponding tab has been seen', async () => {
    const now = Date.now()
    h.invokeImpl.mockResolvedValueOnce({
      currentVersion: '0.3.7',
      inboxOk: true,
      releasesOk: true,
      replies: [
        { id: 'rep_1', reportId: 'r_1', reportMessage: 'Текст отстаёт', kind: 'bug', message: 'Починили таймер Spotify!', createdAt: now - 5000 },
      ],
      announcements: [],
      releases: [
        { version: '0.3.7', title: 'Nocturne 0.3.7', notes: 'Исправлено', publishedAt: new Date(now - 60_000).toISOString(), url: '' },
      ],
      sentReports: [{ id: 'r_1', kind: 'bug', preview: 'Текст отстаёт', createdAt: now - 10_000 }],
    })

    await useNotifications.getState().refresh(true)
    const beforeOpen = useNotifications.getState()
    expect(unreadNotificationCount(beforeOpen.items, beforeOpen.seenIds)).toBe(2)

    beforeOpen.openSheet()
    const afterOpen = useNotifications.getState()
    expect(h.sheetOpenCalls).toEqual([{ kind: 'notifications' }])
    expect(unreadByTab(afterOpen.items, afterOpen.seenIds)).toEqual({ replies: 1, updates: 1 })
    await afterOpen.markTabRead('replies')
    const afterReplies = useNotifications.getState()
    expect(unreadByTab(afterReplies.items, afterReplies.seenIds)).toEqual({ replies: 0, updates: 1 })
    expect(afterReplies.highlightedIds).toEqual(['reply:rep_1'])
    await afterReplies.markTabRead('updates')
    const afterUpdates = useNotifications.getState()
    expect(unreadNotificationCount(afterUpdates.items, afterUpdates.seenIds)).toBe(0)
    expect(afterUpdates.highlightedIds).toEqual(['rel:0.3.7'])
    await afterUpdates.markTabRead('updates')
    expect(useNotifications.getState().highlightedIds).toEqual(['rel:0.3.7'])
    await afterUpdates.markTabRead('replies')
    expect(useNotifications.getState().highlightedIds).toEqual([])

    // User closes sheet and later a second reply arrives
    h.sheetKind = null
    h.invokeImpl.mockResolvedValueOnce({
      currentVersion: '0.3.7',
      inboxOk: true,
      releasesOk: true,
      replies: [
        { id: 'rep_2', reportId: 'r_2', reportMessage: 'Плейлист', kind: 'bug', message: 'И это готово', createdAt: now + 5000 },
        { id: 'rep_1', reportId: 'r_1', reportMessage: 'Текст отстаёт', kind: 'bug', message: 'Починили таймер Spotify!', createdAt: now - 5000 },
      ],
      announcements: [],
      releases: [
        { version: '0.3.7', title: 'Nocturne 0.3.7', notes: 'Исправлено', publishedAt: new Date(now - 60_000).toISOString(), url: '' },
      ],
      sentReports: [],
    })

    await useNotifications.getState().refresh(true)
    const nextState = useNotifications.getState()
    expect(unreadNotificationCount(nextState.items, nextState.seenIds)).toBe(1)
    const replyToast = h.toastCalls.find((t) => t.text.includes('Ответ от разработчика'))
    expect(replyToast?.action?.label).toBe('Открыть')
    replyToast?.action?.run()
    expect(h.sheetOpenCalls.at(-1)).toEqual({ kind: 'notifications', initialTab: 'replies' })
  })

  it('a refresh on the replies tab leaves new announcements and releases unread after reopening', async () => {
    const payload = {
      currentVersion: '1.0.0', sentReports: [], releasesOk: true, inboxOk: true,
      replies: [{ id: 'answered', reportId: '1', message: 'Да', createdAt: 1 }],
      announcements: [{ id: 'news', title: 'Новости', message: 'Текст', createdAt: 2 }],
      releases: [{ version: '1.1.0', notes: '', publishedAt: '', url: '' }],
    }
    h.sheetKind = 'notifications'
    h.invokeImpl.mockResolvedValue(payload)
    const state = useNotifications.getState()
    await state.refresh(true)
    await state.markTabRead('replies')
    await state.refresh(true)
    expect(useNotifications.getState().seenIds).toEqual(['reply:answered'])
    useNotifications.setState({ hydrated: false, seenIds: [] })
    await state.hydrate()
    const reopened = useNotifications.getState()
    expect(unreadByTab(reopened.items, reopened.seenIds)).toEqual({ replies: 0, updates: 2 })
    await state.markTabRead('updates')
    await state.markTabRead('updates')
    expect(useNotifications.getState().seenIds).toEqual(['reply:answered', 'ann:news', 'rel:1.1.0'])
  })

  it('orders replies, available updates, and other items with a transitive comparator invariant to input order', () => {
    const replies = [
      { id: 'r_old', reportId: 'rep1', reportMessage: 'A', kind: 'bug', message: 'Old reply', createdAt: 1000 },
      { id: 'r_new', reportId: 'rep2', reportMessage: 'B', kind: 'bug', message: 'New reply', createdAt: 5000 },
    ]
    const announcements = [
      { id: 'a_mid', title: 'News', message: 'Mid', createdAt: 3000 },
    ]
    const releases = [
      { version: '0.3.6', title: '0.3.6', notes: '', publishedAt: new Date(2000).toISOString(), url: '' },
      { version: '0.3.8', title: '0.3.8', notes: '', publishedAt: new Date(1500).toISOString(), url: '' },
      { version: '0.3.7', title: '0.3.7', notes: '', publishedAt: new Date(4000).toISOString(), url: '' },
    ]
    const update = { phase: 'available', version: '0.3.8', notes: '' }

    const forward = buildFeedItems({ currentVersion: '0.3.7', replies, announcements, releases }, update)
    const reversed = buildFeedItems(
      { currentVersion: '0.3.7', replies: [...replies].reverse(), announcements, releases: [...releases].reverse() },
      update,
    )

    const expected = ['reply:r_new', 'reply:r_old', 'rel:0.3.8', 'rel:0.3.7', 'ann:a_mid', 'rel:0.3.6']
    expect(forward.map((i) => i.itemId)).toEqual(expected)
    expect(reversed.map((i) => i.itemId)).toEqual(expected)
  })
})

describe('Nocturne to Alcyrel release notices', () => {
  const note = (version: string) => ({ version, title: version, notes: '', publishedAt: '2026-12-01', url: '' })
  const payload = { currentVersion: '0.4.0', replies: [], announcements: [], releases: [note('0.4.0'), note('v0.4.0+build.2'), note('0.4.1'), note('0.4.2')] }

  it('lists one canonical entry per version and highlights only the native offer', () => {
    const items = buildFeedItems(payload, { phase: 'available', version: 'v0.4.2' })
    expect(items.map(x => x.itemId)).toEqual(['rel:0.4.2', 'rel:0.4.0', 'rel:0.4.1'])
    expect(items.filter(x => x.kind === 'release' && x.isAvailable)).toHaveLength(1)
    expect(buildFeedItems(payload, { phase: 'none' }).filter(x => x.kind === 'release' && x.isAvailable)).toHaveLength(0)
    expect(buildFeedItems(payload, { phase: 'available', version: '0.4.0' }).filter(x => x.kind === 'release' && x.isAvailable)).toHaveLength(0)
    expect(compareSemver('0.4.0-rc.12', '0.4.0-rc.9')).toBeGreaterThan(0)
    expect(compareSemver('0.4.0-rc.1', '0.4.0')).toBeLessThan(0)
  })

  it('migrates read markers without making the current release unread on every launch', async () => {
    h.storeData.set('notifications-read', { seeded: true, seenIds: ['rel:v0.4.0+old', 'reply:9'] })
    for (let run = 0; run < 3; run++) {
      useNotifications.setState({ hydrated: false, seeded: false, seenIds: [], items: [] })
      h.invokeImpl.mockResolvedValueOnce({ ...payload, releases: [note('v0.4.0'), note('0.4.0')], sentReports: [], inboxOk: true, releasesOk: true })
      await useNotifications.getState().refresh(true)
      const { items, seenIds } = useNotifications.getState()
      expect(items).toHaveLength(1)
      expect(seenIds).toContain('reply:9')
      expect(unreadNotificationCount(items, seenIds)).toBe(0)
      await useNotifications.getState().markSeen('rel:v0.4.0')
      expect(useNotifications.getState().seenIds.filter(id => id.startsWith('rel:'))).toEqual(['rel:0.4.0'])
    }
  })
})
