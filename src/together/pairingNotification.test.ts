import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { notifyComparison } from './pairingNotification'

const h = vi.hoisted(() => ({ invoke: vi.fn(), native: true, log: vi.fn() }))
vi.mock('../lib/tauri', () => ({ isTauri: () => h.native }))
vi.mock('../lib/journal', () => ({ journal: h.log }))
vi.mock('./pairing', () => ({ COMPARE_MS: 120_000 }))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: h.invoke,
  Channel: class { constructor(public onmessage: () => void) {} },
}))

beforeEach(() => {
  h.invoke.mockReset().mockResolvedValue(null)
  h.native = true
})
afterEach(() => vi.useRealTimers())

test('Windows receives only the invitation flag, click channel and bounded expiration', async () => {
  h.invoke.mockResolvedValueOnce('invite-a')
  const accept = vi.fn(() => true)
  const before = Date.now()
  notifyComparison(accept, 600_000)
  await vi.waitFor(() => expect(h.invoke).toHaveBeenCalledOnce())
  const [name, data] = h.invoke.mock.calls[0]
  expect(name).toBe('show_pairing_notification')
  expect(data).toEqual({ invitation: true, expiresAt: expect.any(Number), onClick: expect.any(Object) })
  expect(data.expiresAt).toBeGreaterThanOrEqual(before + 300_000)
  expect(data.expiresAt).toBeLessThanOrEqual(Date.now() + 300_000)
  expect(accept).not.toHaveBeenCalled()
  data.onClick.onmessage()
  expect(accept).toHaveBeenCalledOnce()
  expect(h.invoke).toHaveBeenCalledWith('tray_show_main')
})

test('one click restores the player once, without sending personal data to Windows', async () => {
  h.invoke.mockResolvedValueOnce('toast-a')
  const review = vi.fn(() => true)
  const stop = notifyComparison(review)
  await vi.waitFor(() => expect(h.invoke).toHaveBeenCalledOnce())
  const [name, data] = h.invoke.mock.calls[0]
  expect(name).toBe('show_pairing_notification')
  expect(Object.keys(data).sort()).toEqual(['expiresAt', 'onClick'])
  expect(review).not.toHaveBeenCalled()
  data.onClick.onmessage()
  data.onClick.onmessage()
  stop?.()
  expect(review).toHaveBeenCalledOnce()
  expect(h.invoke.mock.calls.slice(1)).toEqual([
    ['clear_pairing_notification', { id: 'toast-a' }],
    ['tray_show_main'],
  ])
})

test('cancel during native delivery withdraws that banner even if its ID arrives late', async () => {
  let resolve!: (id: string) => void
  h.invoke.mockReturnValueOnce(new Promise<string>(done => { resolve = done }))
  const review = vi.fn(() => true)
  const stop = notifyComparison(review)
  await vi.waitFor(() => expect(h.invoke).toHaveBeenCalledOnce())
  stop?.()
  h.invoke.mock.calls[0][1].onClick.onmessage()
  resolve('old')
  await vi.waitFor(() => expect(h.invoke).toHaveBeenCalledWith('clear_pairing_notification', { id: 'old' }))
  expect(review).not.toHaveBeenCalled()
  expect(h.invoke).not.toHaveBeenCalledWith('tray_show_main')
})

test('a late or stale click cannot foreground the player, even if the webview timer was throttled', async () => {
  const review = vi.fn(() => false)
  const stop = notifyComparison(review)
  await vi.waitFor(() => expect(h.invoke).toHaveBeenCalledOnce())
  const { onClick, expiresAt } = h.invoke.mock.calls[0][1]
  onClick.onmessage()
  expect(review).toHaveBeenCalledOnce()
  vi.useFakeTimers()
  vi.setSystemTime(expiresAt)
  onClick.onmessage()
  expect(review).toHaveBeenCalledOnce()
  expect(h.invoke).not.toHaveBeenCalledWith('tray_show_main')
  stop?.()
})

test('no native call in a browser and no interruption if Windows blocks delivery', async () => {
  h.native = false
  expect(notifyComparison(() => true)).toBeUndefined()
  h.native = true
  h.invoke.mockRejectedValueOnce(new Error('unavailable'))
  const review = vi.fn(() => true)
  notifyComparison(review)
  await vi.waitFor(() => expect(h.log).toHaveBeenCalledOnce())
  expect(h.invoke).toHaveBeenCalledOnce()
  expect(review).not.toHaveBeenCalled()
})
