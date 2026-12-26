import { QueryClient } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Friend } from '../vk/models'
import { beginPairing, cancelPairing, confirmPairing, usePairingTask } from './pairingTask'

const h = vi.hoisted(() => ({
  session: { phase: 'ready', user: { id: 1 } },
  listeners: new Set<() => void>(),
  verified: vi.fn<typeof import('./friendAccess').verifiedFriends>(),
  start: vi.fn<typeof import('./pairing').startPairing>(),
  save: vi.fn<typeof import('./links').saveLink>(),
  links: vi.fn<typeof import('./links').loadLinks>(),
  toast: vi.fn(),
  notify: vi.fn<(onClick: () => void) => () => void>(),
  dismiss: vi.fn(),
}))
vi.mock('../app/session', () => ({
  useSession: {
    getState: () => h.session,
    subscribe(fn: () => void) {
      h.listeners.add(fn)
      return () => h.listeners.delete(fn)
    },
  },
}))
vi.mock('../vk/api', () => ({ getMeId: () => h.session.user.id }))
vi.mock('../app/toast', () => ({ toast: h.toast }))
vi.mock('./friendAccess', () => ({ verifiedFriends: h.verified }))
vi.mock('./pairing', () => ({ startPairing: h.start }))
vi.mock('./links', () => ({ saveLink: h.save, loadLinks: h.links }))
vi.mock('./pairingNotification', () => ({ notifyComparison: h.notify }))

const friend = { id: 2, name: 'Мария', canSeeAudio: true }
const link = { topic: 'a'.repeat(64), key: {} as CryptoKey }
const client = new QueryClient()
const invalidate = vi.spyOn(client, 'invalidateQueries')
const state = usePairingTask.getState
const transport = { confirm: vi.fn(), close: vi.fn() }
const start = async () => {
  await beginPairing(1, friend, client)
  return h.start.mock.lastCall![2]
}

beforeEach(() => {
  vi.clearAllMocks()
  h.session = { phase: 'ready', user: { id: 1 } }
  h.verified.mockResolvedValue([friend])
  h.save.mockResolvedValue(undefined)
  h.links.mockResolvedValue(new Map())
  h.start.mockReturnValue(transport)
  h.notify.mockReturnValue(h.dismiss)
})

afterEach(() => {
  cancelPairing()
  vi.unstubAllGlobals()
  expect(h.listeners.size).toBe(0)
})

describe('authenticated VK friend pairing confirmation', () => {
  test('accepting an invitation opens the safety code review and never auto-confirms without user approval', async () => {
    const invite = { request: 'a'.repeat(64), until: Date.now() + 30_000 }
    await beginPairing(1, friend, client, invite)
    expect(h.start).toHaveBeenCalledWith(1, friend.id, expect.any(Object), invite)
    expect(state()).toMatchObject({ reviewOpen: true, task: { phase: 'waiting', incoming: true } })
    h.start.mock.lastCall![2].onCompare('552100')
    expect(state()).toMatchObject({ reviewOpen: true, task: { phase: 'compare', digits: '552100' } })
    expect(transport.confirm).not.toHaveBeenCalled()
    expect(h.save).not.toHaveBeenCalled()
  })

  test.each(['already linked', 'removed friend', 'expired'])('rejects invitation on click if %s', async reason => {
    if (reason === 'removed friend') h.verified.mockResolvedValueOnce([])
    if (reason === 'already linked') h.links.mockResolvedValueOnce(new Map([[friend.id, link]]))
    await beginPairing(1, friend, client, { request: 'b'.repeat(64), until: Date.now() + (reason === 'expired' ? -1 : 30_000) })
    expect(state()).toMatchObject({ reviewOpen: false, task: null })
    expect(h.start).not.toHaveBeenCalled()
    expect(h.save).not.toHaveBeenCalled()
    expect(h.toast).toHaveBeenCalledOnce()
  })

  test('a Windows click opens only the live safety code dialog and never confirms automatically', async () => {
    const remote = await start()
    expect(h.notify).not.toHaveBeenCalled()
    remote.onCompare('001234')
    remote.onCompare('001234')
    expect(h.notify).toHaveBeenCalledOnce()
    expect(state().reviewOpen).toBe(false)
    const click = h.notify.mock.calls[0][0]
    click()
    expect(state()).toMatchObject({ reviewOpen: true, task: { phase: 'compare', digits: '001234' } })
    expect(transport.confirm).not.toHaveBeenCalled()
    confirmPairing(state().task!)
    expect(h.dismiss).toHaveBeenCalledOnce()
    click()
    expect(state().reviewOpen).toBe(false)
    expect(transport.confirm).toHaveBeenCalledOnce()
  })

  test('cancelled or expired notifications cannot reveal a later comparison', async () => {
    const remote = await start()
    remote.onCompare('111111')
    const stale = h.notify.mock.calls[0][0]
    cancelPairing()
    expect(h.dismiss).toHaveBeenCalledOnce()
    const next = await start()
    next.onCompare('222222')
    stale()
    expect(state()).toMatchObject({ reviewOpen: false, task: { phase: 'compare', digits: '222222' } })
    next.onError()
    expect(h.dismiss).toHaveBeenCalledTimes(2)
    h.notify.mock.calls[1][0]()
    expect(state()).toMatchObject({ reviewOpen: false, task: null })
  })

  test('closing the panel keeps the request alive until local confirmation and a remote acknowledgement', async () => {
    const remote = await start()
    usePairingTask.setState({ inPanel: true })
    const waiting = state().task!
    expect(waiting.phase).toBe('waiting')
    usePairingTask.setState({ inPanel: false })
    expect(state().task).toBe(waiting)
    expect(h.listeners.size).toBe(1)
    confirmPairing(waiting)
    expect(transport.confirm).not.toHaveBeenCalled()
    remote.onCompare('001234')
    const comparison = state().task!
    expect(state()).toMatchObject({ inPanel: false, task: { phase: 'compare', digits: '001234', friend } })
    expect(transport.close).not.toHaveBeenCalled()
    remote.onLinked(link)
    expect(h.save).not.toHaveBeenCalled()
    confirmPairing(comparison)
    confirmPairing(comparison)
    expect(transport.confirm).toHaveBeenCalledOnce()
    expect(state().task?.phase).toBe('confirmed')
    expect(h.save).not.toHaveBeenCalled()
    remote.onLinked(link)
    remote.onLinked(link)
    await vi.waitFor(() => expect(state().task).toBeNull())
    expect(h.save).toHaveBeenCalledExactlyOnceWith(1, friend.id, link)
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['together-links', 1] })
    expect(h.toast).toHaveBeenCalledWith(expect.stringContaining('Мария'), 'added')
    expect(transport.close).toHaveBeenCalledOnce()
    expect(h.listeners.size).toBe(0)
  })

  test('cancel during verification unsubscribes immediately and ignores a late VK response', async () => {
    let finish!: (friends: Friend[]) => void
    h.verified.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const pending = beginPairing(1, friend, client)
    expect(state().task?.phase).toBe('checking')
    expect(h.listeners.size).toBe(1)
    cancelPairing()
    expect(h.listeners.size).toBe(0)
    finish([friend])
    await pending
    expect(state().task).toBeNull()
    expect(h.start).not.toHaveBeenCalled()
    expect(h.toast).not.toHaveBeenCalled()
  })

  test('an old comparison, timeout or completion cannot alter a restarted request', async () => {
    const previous = await start()
    previous.onCompare('012345')
    const stale = state().task!
    cancelPairing()
    const remote = await start()
    previous.onCompare('654321')
    expect(state().task?.phase).toBe('waiting')
    remote.onCompare('123456')
    confirmPairing(stale)
    expect(state().task?.phase).toBe('compare')
    confirmPairing(state().task!)
    previous.onLinked(link)
    previous.onError()
    expect(state().task).toMatchObject({ phase: 'confirmed', digits: '123456' })
    expect(h.save).not.toHaveBeenCalled()
    expect(h.toast).not.toHaveBeenCalled()
  })

  test.each(['logout', 'switch', 'pagehide'])('%s stops waiting and clears private digits', async reason => {
    const page = new EventTarget()
    vi.stubGlobal('window', page)
    const remote = await start()
    remote.onCompare('000008')
    confirmPairing(state().task!)
    if (reason === 'pagehide') page.dispatchEvent(new Event('pagehide'))
    else {
      if (reason === 'switch') h.session.user.id = 3
      else h.session.phase = 'none'
      for (const notify of h.listeners) notify()
    }
    remote.onLinked(link)
    expect(state()).toMatchObject({ task: null, inPanel: false })
    expect(h.listeners.size).toBe(0)
    expect(transport.close).toHaveBeenCalledOnce()
    expect(h.save).not.toHaveBeenCalled()
  })

  test('the handshake timeout clears the pending comparison and reports it only once', async () => {
    const remote = await start()
    remote.onCompare('551234')
    remote.onError()
    remote.onError()
    expect(state().task).toBeNull()
    expect(h.listeners.size).toBe(0)
    expect(h.toast).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'error')
    expect(h.save).not.toHaveBeenCalled()
  })

  test('a failed verification never starts the handshake', async () => {
    h.verified.mockRejectedValueOnce(new Error('offline'))
    await beginPairing(1, friend, client)
    expect(h.start).not.toHaveBeenCalled()
    expect(h.listeners.size).toBe(0)
    expect(h.toast).toHaveBeenCalledWith(expect.any(String), 'error')
  })

  test('a failed write does not mark the pair as linked', async () => {
    h.save.mockRejectedValueOnce(new Error('storage unavailable'))
    const remote = await start()
    remote.onCompare('412300')
    confirmPairing(state().task!)
    remote.onLinked(link)
    await vi.waitFor(() => expect(state().task).toBeNull())
    expect(invalidate).not.toHaveBeenCalled()
    expect(h.toast).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'error')
  })
})
