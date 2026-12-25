import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { FakeSocket } from '../test/fakeRelay'
import { startPairing, type Pairing, type PairLink } from './pairing'
import { seal, unseal } from './seal'

const active: Pairing[] = []
const a = 1834287542
const b = 1973473521
const until = (fn: () => boolean) => vi.waitFor(() => expect(fn()).toBe(true), { interval: 20, timeout: 3500 })

function choose(me: number, friend: number) {
  const comparisons: string[] = []
  let comparedAt = 0
  const links: PairLink[] = []
  const onError = vi.fn()
  const handle = startPairing(me, friend, {
    onCompare(digits) {
      comparedAt = Date.now()
      comparisons.push(digits)
    },
    onLinked: (link) => links.push(link),
    onError,
  })
  active.push(handle)
  return { ...handle, comparisons, links, onError, get comparedAt() { return comparedAt } }
}

beforeEach(() => {
  vi.stubGlobal('WebSocket', FakeSocket)
  FakeSocket.hub.clear()
  FakeSocket.frames = []
})

afterEach(() => {
  for (const p of active.splice(0)) p.close()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('mutual one-time confirmation of friends', () => {
  test('both devices compare the same digits and agree on a private link only after both accept', async () => {
    const first = choose(a, b)
    const second = choose(b, a)
    second.confirm() // Cannot approve before the digits are visible.
    await until(() => first.comparisons.length === 1 && second.comparisons.length === 1)
    expect(first.comparisons).toEqual(second.comparisons)
    expect(first.comparisons[0]).toMatch(/^\d{6}$/)
    first.confirm()
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(first.links).toEqual([])
    expect(second.links).toEqual([])
    second.confirm()
    second.confirm()
    await until(() => first.links.length === 1 && second.links.length === 1)
    const [left] = first.links
    const [right] = second.links
    expect(left.topic).toBe(right.topic)
    expect(left.topic).toMatch(/^[a-f0-9]{64}$/)
    expect(JSON.stringify(FakeSocket.frames)).not.toContain(left.topic)
    expect(left.key.extractable).toBe(false)
    expect(left.key.algorithm).toMatchObject({ name: 'AES-GCM', length: 256 })
    expect(await unseal(right.key, await seal(left.key, { test: true }))).toEqual({ test: true })
    expect([...FakeSocket.hub.values()].every((set) => !set.size)).toBe(true)
    expect(first.onError).not.toHaveBeenCalled()
    expect(second.onError).not.toHaveBeenCalled()
  })

  test('cancellation during comparison prevents the link even if the other device approves', async () => {
    const first = choose(b, a)
    const second = choose(a, b)
    await until(() => first.comparisons.length === 1 && second.comparisons.length === 1)
    first.close()
    first.confirm()
    second.confirm()
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(first.links).toEqual([])
    expect(second.links).toEqual([])
    expect(first.onError).not.toHaveBeenCalled()
  })

  test('a later search needs fresh consent even when earlier relay traffic arrives again', async () => {
    const first = choose(a, b)
    await until(() => FakeSocket.frames.some(({ frame }) => frame[0] === 'EVENT'))
    const second = choose(b, a)
    await until(() => first.comparisons.length === 1 && second.comparisons.length === 1)
    second.confirm()
    first.confirm()
    await until(() => first.links.length === 1 && second.links.length === 1)
    const previous = FakeSocket.frames.filter(({ frame }) => frame[0] === 'EVENT')
    const again = choose(a, b)
    await until(() => [...FakeSocket.hub.values()].some((sockets) => sockets.size > 0))
    for (const { url, frame } of previous) {
      const socket = FakeSocket.hub.get(url)?.values().next().value
      socket?.fanOut(frame[1] as Parameters<FakeSocket['fanOut']>[0])
    }
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(again.comparisons).toEqual([])
    expect(again.links).toEqual([])
    const partner = choose(b, a)
    await until(() => again.comparisons.length === 1 && partner.comparisons.length === 1)
    expect(again.comparisons).toEqual(partner.comparisons)
    expect(again.links).toEqual([])
    expect(partner.links).toEqual([])
  })

  test('the search lasts five minutes and explicit cancellation is silent', async () => {
    vi.useFakeTimers()
    const first = choose(a, b)
    const second = choose(b, a + 1)
    second.close()
    vi.advanceTimersByTime(299_999)
    expect(first.onError).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(first.onError).toHaveBeenCalledOnce()
    expect(second.onError).not.toHaveBeenCalled()
    expect(first.comparisons).toEqual([])
    expect(second.comparisons).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  test('a late match gets two minutes from first comparison, unaffected by further messages', async () => {
    vi.useFakeTimers()
    const first = choose(a, b)
    vi.advanceTimersByTime(295_000)
    const second = choose(b, a)
    await until(() => first.comparisons.length === 1 && second.comparisons.length === 1)
    const deadline = first.comparedAt + 120_000
    // Let several periodic confirmations arrive before the first account makes a choice.
    await vi.advanceTimersByTimeAsync(6500)
    expect(first.onError).not.toHaveBeenCalled()
    expect(first.comparisons).toHaveLength(1)
    vi.advanceTimersByTime(deadline - Date.now() - 1)
    expect(first.onError).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(first.onError).toHaveBeenCalledOnce()
    second.close()
    await vi.advanceTimersByTimeAsync(100)
    expect(vi.getTimerCount()).toBe(0)
    expect([...FakeSocket.hub.values()].every(sockets => !sockets.size)).toBe(true)
  })

  test('successful pairing clears both deadlines and stops retrying', async () => {
    vi.useFakeTimers()
    const first = choose(a, b)
    const second = choose(b, a)
    await until(() => first.comparisons.length === 1 && second.comparisons.length === 1)
    first.confirm()
    second.confirm()
    await until(() => first.links.length === 1 && second.links.length === 1)
    await vi.advanceTimersByTimeAsync(100)
    expect(vi.getTimerCount()).toBe(0)
    expect(first.onError).not.toHaveBeenCalled()
    expect(second.onError).not.toHaveBeenCalled()
  })

  test('rejects invalid accounts before opening a relay', async () => {
    const invalid = [choose(a, a), choose(0, b), choose(a, 2.5)]
    await until(() => invalid.every((p) => p.onError.mock.calls.length === 1))
    expect(FakeSocket.hub.size).toBe(0)
  })
})
