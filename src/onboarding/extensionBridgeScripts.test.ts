import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import vm from 'node:vm'
import { describe, expect, test, vi } from 'vitest'

const EXT_DIR = resolve(import.meta.dirname, '../../extension/alcyrel-bridge')
const EXT_ID = 'jlpjgmlhbphfaicpehpkeonpemkkdjih'

type Listener = (...args: any[]) => any

function createBackgroundHarness(options?: {
  cookiesByUrl?: Record<string, any[]>
  sessionStorage?: Map<string, any>
  localStorage?: Map<string, any>
  now?: () => number
}) {
  const portMessageListeners: Listener[] = []
  const portDisconnectListeners: Listener[] = []
  const runtimeMessageListeners: Listener[] = []
  const winRemovedListeners: Listener[] = []
  const tabRemovedListeners: Listener[] = []
  const alarmListeners: Listener[] = []
  const storage = options?.localStorage ?? new Map<string, any>()
  const sessionStore = options?.sessionStorage
  const postedToNative: any[] = []
  const createdWindows: any[] = []
  const updatedWindows: any[] = []
  const removedWindows: number[] = []
  let nextWinId = 100

  let portDisconnected = false
  const makePort = () => ({
    onMessage: { addListener: (fn: Listener) => portMessageListeners.push(fn) },
    onDisconnect: { addListener: (fn: Listener) => portDisconnectListeners.push(fn) },
    postMessage: (msg: any) => postedToNative.push(msg),
    disconnect: () => {
      portDisconnected = true
    },
  })

  const chrome = {
    runtime: {
      id: EXT_ID,
      lastError: null as any,
      getURL: (p: string) => `chrome-extension://${EXT_ID}/${p.replace(/^\/+/, '')}`,
      connectNative: vi.fn(() => makePort()),
      sendMessage: vi.fn(() => Promise.resolve()),
      onMessage: { addListener: (fn: Listener) => runtimeMessageListeners.push(fn) },
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
    },
    cookies: {
      getAll: vi.fn(async ({ url }: { url: string }) => options?.cookiesByUrl?.[url] ?? []),
      onChanged: { addListener: () => {} },
    },
    storage: {
      local: {
        get: vi.fn(async (keys: string[]) => {
          const out: Record<string, any> = {}
          for (const k of keys) if (storage.has(k)) out[k] = storage.get(k)
          return out
        }),
        set: vi.fn(async (obj: Record<string, any>) => {
          for (const [k, v] of Object.entries(obj)) storage.set(k, v)
        }),
        remove: vi.fn(async (keys: string | string[]) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) storage.delete(k)
        }),
      },
      ...(sessionStore
        ? {
            session: {
              get: vi.fn(async (keys: string[]) => {
                const out: Record<string, any> = {}
                for (const k of keys) if (sessionStore.has(k)) out[k] = sessionStore.get(k)
                return out
              }),
              set: vi.fn(async (obj: Record<string, any>) => {
                for (const [k, v] of Object.entries(obj)) sessionStore.set(k, v)
              }),
            },
          }
        : {}),
    },
    alarms: {
      get: vi.fn(async () => null),
      create: vi.fn(),
      clear: vi.fn(async () => true),
      onAlarm: { addListener: (fn: Listener) => alarmListeners.push(fn) },
    },
    windows: {
      create: vi.fn(async (opts: any) => {
        const win = { id: nextWinId++, ...opts }
        createdWindows.push(win)
        return win
      }),
      update: vi.fn(async (id: number, opts: any) => {
        updatedWindows.push({ id, ...opts })
        return { id }
      }),
      remove: vi.fn(async (id: number) => {
        removedWindows.push(id)
      }),
      onRemoved: { addListener: (fn: Listener) => winRemovedListeners.push(fn) },
    },
    tabs: {
      create: vi.fn(async (opts: any) => ({ id: nextWinId++, ...opts })),
      update: vi.fn(async (id: number) => ({ id })),
      remove: vi.fn(async () => {}),
      onRemoved: { addListener: (fn: Listener) => tabRemovedListeners.push(fn) },
    },
  }

  const code = readFileSync(resolve(EXT_DIR, 'background.js'), 'utf8')
  const FakeDate = options?.now ? { now: options.now } : Date
  const ctx = vm.createContext({ chrome, URL, Set, Map, Promise, setTimeout, clearTimeout, Date: FakeDate, console })
  vm.runInContext(code, ctx)

  const emitNative = (msg: any) => {
    for (const fn of portMessageListeners) fn(msg)
  }
  const emitAlarm = (name: string) => {
    for (const fn of alarmListeners) fn({ name })
  }
  const sendRuntimeMessage = (msg: any, sender: any) =>
    new Promise<any>((resolveResp) => {
      for (const fn of runtimeMessageListeners) {
        fn(msg, sender, (resp: any) => resolveResp(resp))
      }
    })
  const emitWindowRemoved = (winId: number) => {
    for (const fn of winRemovedListeners) fn(winId)
  }
  const emitTabRemoved = (tabId: number) => {
    for (const fn of tabRemovedListeners) fn(tabId)
  }

  return {
    chrome,
    storage,
    postedToNative,
    createdWindows,
    updatedWindows,
    removedWindows,
    isPortDisconnected: () => portDisconnected,
    emitNative,
    emitAlarm,
    sendRuntimeMessage,
    emitWindowRemoved,
    emitTabRemoved,
  }
}

class FakeEl {
  tagName: string
  id = ''
  className = ''
  private _textContent = ''
  hidden = false
  type = ''
  checked = false
  disabled = false
  href = ''
  target = ''
  rel = ''
  children: FakeEl[] = []
  listeners = new Map<string, Listener[]>()

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }
  get textContent() {
    return this._textContent
  }
  set textContent(value: string) {
    this._textContent = value
    if (value === '') this.children = []
  }
  appendChild(child: FakeEl) {
    this.children.push(child)
    return child
  }
  addEventListener(ev: string, fn: Listener) {
    const arr = this.listeners.get(ev) ?? []
    arr.push(fn)
    this.listeners.set(ev, arr)
  }
  click() {
    if (this.disabled) return
    for (const fn of this.listeners.get('click') ?? []) fn({ stopPropagation() {}, preventDefault() {} })
  }
  toggle(next: boolean) {
    this.checked = next
    for (const fn of this.listeners.get('change') ?? []) fn({ stopPropagation() {} })
  }
}

function createPairDomHarness(sendMessageImpl: (msg: any, cb: (resp: any) => void) => void) {
  const els = new Map<string, FakeEl>([
    ['subtitle', new FakeEl('p')],
    ['list', new FakeEl('div')],
    ['feedback', new FakeEl('p')],
    ['confirmBtn', new FakeEl('button')],
    ['cancelBtn', new FakeEl('button')],
  ])
  const winListeners = new Map<string, Listener[]>()
  const docListeners = new Map<string, Listener[]>()
  const msgListeners: Listener[] = []
  let closed = false

  const document = {
    hidden: false,
    getElementById: (id: string) => els.get(id) ?? null,
    createElement: (tag: string) => new FakeEl(tag),
    addEventListener: (ev: string, fn: Listener) => {
      const arr = docListeners.get(ev) ?? []
      arr.push(fn)
      docListeners.set(ev, arr)
    },
  }
  const windowObj = {
    addEventListener: (ev: string, fn: Listener) => {
      const arr = winListeners.get(ev) ?? []
      arr.push(fn)
      winListeners.set(ev, arr)
    },
    close: () => {
      closed = true
    },
  }
  const chrome = {
    runtime: {
      lastError: null as any,
      sendMessage: vi.fn(sendMessageImpl),
      onMessage: { addListener: (fn: Listener) => msgListeners.push(fn) },
    },
  }

  let now = 10_000
  let nextTimerId = 1
  const timers = new Map<number, () => void>()
  const FakeDate = { now: () => now }

  const code = readFileSync(resolve(EXT_DIR, 'pair.js'), 'utf8')
  const ctx = vm.createContext({
    chrome,
    document,
    window: windowObj,
    Date: FakeDate,
    Set,
    Array,
    setTimeout: (fn: () => void) => {
      const id = nextTimerId++
      timers.set(id, fn)
      return id
    },
    clearTimeout: (id: number) => {
      timers.delete(id)
    },
  })
  vm.runInContext(code, ctx)

  return {
    els,
    chrome,
    isClosed: () => closed,
    advanceNow: (ms: number) => {
      now += ms
    },
    runTimers: () => {
      for (const [id, fn] of Array.from(timers.entries())) {
        timers.delete(id)
        fn()
      }
    },
    emitRuntimeMessage: (msg: any) => {
      for (const fn of msgListeners) fn(msg)
    },
    fireFocus: () => {
      for (const fn of winListeners.get('focus') ?? []) fn()
    },
    fireVisibility: () => {
      for (const fn of docListeners.get('visibilitychange') ?? []) fn()
    },
  }
}

describe('Alcyrel Мост Chrome extension scripts', () => {
  test('background.js rejects untrusted and lookalike senders, allows exact popup/pair URLs', async () => {
    const h = createBackgroundHarness()
    const bad1 = await h.sendRuntimeMessage({ type: 'ALCYREL_GET_UI_STATE' }, { id: 'other', url: `chrome-extension://${EXT_ID}/popup.html` })
    expect(bad1.ok).toBe(false)

    const bad2 = await h.sendRuntimeMessage(
      { type: 'ALCYREL_GET_UI_STATE' },
      { id: EXT_ID, tab: { id: 1 }, url: `chrome-extension://${EXT_ID}/popup.html.evil.js` },
    )
    expect(bad2.ok).toBe(false)

    const reqPromise = h.sendRuntimeMessage(
      { type: 'ALCYREL_GET_UI_STATE' },
      { id: EXT_ID, tab: { id: 2 }, url: `chrome-extension://${EXT_ID}/pair.html` },
    )
    await new Promise((r) => setTimeout(r, 10))
    const getStateReq = h.postedToNative.find((m) => m.type === 'get_state')
    expect(getStateReq).toBeDefined()
    h.emitNative({ type: 'state', reqId: getStateReq.reqId, ok: true, pairing: null, alreadyConnected: ['vk'], syncActive: false })
    const okResp = await reqPromise
    expect(okResp).toMatchObject({ ok: true, appOnline: true, pairing: null, alreadyConnected: ['vk'], syncActive: false })
  })

  test('background.js deduplicates concurrent open_pair windows and sends pair_cancel when popup window is closed via X', async () => {
    const h = createBackgroundHarness()
    h.emitNative({ type: 'open_pair', pairId: 42, platforms: ['youtube'], alreadyConnected: [] })
    h.emitNative({ type: 'open_pair', pairId: 42, platforms: ['youtube'], alreadyConnected: [] })
    await new Promise((r) => setTimeout(r, 10))

    expect(h.createdWindows).toHaveLength(1)
    const winId = h.createdWindows[0].id

    h.emitWindowRemoved(winId)
    await new Promise((r) => setTimeout(r, 10))

    const cancelMsg = h.postedToNative.find((m) => m.type === 'pair_cancel')
    expect(cancelMsg).toMatchObject({ type: 'pair_cancel', pairId: 42 })
  })

  test('background.js does not send pair_cancel when pair window is closed via X while pair_submit is in flight', async () => {
    const h = createBackgroundHarness({
      cookiesByUrl: {
        'https://www.youtube.com/': [
          { name: 'SAPISID', value: 'tok', domain: '.youtube.com', path: '/', secure: true, httpOnly: false },
        ],
      },
    })
    h.emitNative({ type: 'open_pair', pairId: 42, platforms: ['youtube'], alreadyConnected: [] })
    await new Promise((r) => setTimeout(r, 10))

    expect(h.createdWindows).toHaveLength(1)
    const winId = h.createdWindows[0].id

    // Start pair_submit from pair.html — request is now in flight awaiting Rust reply
    const submitPromise = h.sendRuntimeMessage(
      { type: 'ALCYREL_SUBMIT_PAIRING', pairId: 42, platforms: ['youtube'] },
      { id: EXT_ID, tab: { id: 1 }, url: `chrome-extension://${EXT_ID}/pair.html` },
    )
    await new Promise((r) => setTimeout(r, 10))

    const submitReq = h.postedToNative.find((m) => m.type === 'pair_submit')
    expect(submitReq).toMatchObject({ type: 'pair_submit', pairId: 42 })

    // User clicks X to close pair.html while pair_submit is still in flight
    h.emitWindowRemoved(winId)
    await new Promise((r) => setTimeout(r, 10))

    // Must NOT cancel the claimed in-flight pair!
    expect(h.postedToNative.filter((m) => m.type === 'pair_cancel')).toHaveLength(0)

    // Complete the in-flight pair_submit
    h.emitNative({
      type: 'pair_result',
      reqId: submitReq.reqId,
      ok: true,
      syncActive: true,
      results: [{ platform: 'youtube', status: 'connected', accountName: 'Tester' }],
    })
    const resp = await submitPromise
    expect(resp).toMatchObject({ ok: true })
    expect(h.storage.get('alcyrel_native_sync_v2')).toMatchObject({ enabled: true })

    // A later independent open_pair dismissed before submit MUST still send pair_cancel
    h.emitNative({ type: 'open_pair', pairId: 43, platforms: ['vk'], alreadyConnected: [] })
    await new Promise((r) => setTimeout(r, 10))
    const winId2 = h.createdWindows[1].id
    h.emitWindowRemoved(winId2)
    await new Promise((r) => setTimeout(r, 10))
    expect(h.postedToNative.filter((m) => m.type === 'pair_cancel')).toEqual([
      expect.objectContaining({ type: 'pair_cancel', pairId: 43 }),
    ])
  })

  test('background.js ignores ALCYREL_CANCEL_PAIRING and fallback tab dismiss during in-flight submit without clobbering newer open_pair', async () => {
    const h = createBackgroundHarness({
      cookiesByUrl: {
        'https://www.youtube.com/': [
          { name: 'SAPISID', value: 'tok', domain: '.youtube.com', path: '/', secure: true, httpOnly: false },
        ],
      },
    })
    // Force fallback to chrome.tabs.create
    h.chrome.windows.create.mockRejectedValueOnce(new Error('popup blocked'))

    h.emitNative({ type: 'open_pair', pairId: 50, platforms: ['youtube'], alreadyConnected: [] })
    await new Promise((r) => setTimeout(r, 10))
    expect(h.chrome.tabs.create).toHaveBeenCalledTimes(1)
    const tabId = (await h.chrome.tabs.create.mock.results[0].value).id

    const submitPromise = h.sendRuntimeMessage(
      { type: 'ALCYREL_SUBMIT_PAIRING', pairId: 50, platforms: ['youtube'] },
      { id: EXT_ID, tab: { id: tabId }, url: `chrome-extension://${EXT_ID}/pair.html` },
    )
    await new Promise((r) => setTimeout(r, 10))
    const submitReq = h.postedToNative.find((m) => m.type === 'pair_submit')
    expect(submitReq).toMatchObject({ type: 'pair_submit', pairId: 50 })

    // Explicit Cancel click AND closing fallback tab while pair_submit is in flight must not send pair_cancel
    const cancelResp = await h.sendRuntimeMessage(
      { type: 'ALCYREL_CANCEL_PAIRING', pairId: 50 },
      { id: EXT_ID, tab: { id: tabId }, url: `chrome-extension://${EXT_ID}/pair.html` },
    )
    expect(cancelResp).toEqual({ ok: true })
    h.emitTabRemoved(tabId)
    await new Promise((r) => setTimeout(r, 10))
    expect(h.postedToNative.filter((m) => m.type === 'pair_cancel')).toHaveLength(0)

    // Meanwhile a brand-new open_pair (51) arrives before submit 50 completes
    h.emitNative({ type: 'open_pair', pairId: 51, platforms: ['spotify'], alreadyConnected: [] })
    await new Promise((r) => setTimeout(r, 10))
    const win51 = h.createdWindows[0].id

    // Submit 50 finishes — must NOT clobber pendingPair for 51
    h.emitNative({
      type: 'pair_result',
      reqId: submitReq.reqId,
      ok: true,
      syncActive: false,
      results: [{ platform: 'youtube', status: 'connected', accountName: 'Tester' }],
    })
    expect(await submitPromise).toMatchObject({ ok: true })

    // Dismissing window for 51 MUST still send pair_cancel(51)
    h.emitWindowRemoved(win51)
    await new Promise((r) => setTimeout(r, 10))
    expect(h.postedToNative.filter((m) => m.type === 'pair_cancel')).toEqual([
      expect.objectContaining({ type: 'pair_cancel', pairId: 51 }),
    ])
  })

  test('background.js clears stale local sync storage when Alcyrel reports syncActive=false', async () => {
    const h = createBackgroundHarness()
    h.storage.set('alcyrel_native_sync_v2', { enabled: true, lastHash: 'abc' })

    const reqPromise = h.sendRuntimeMessage(
      { type: 'ALCYREL_GET_UI_STATE' },
      { id: EXT_ID, url: `chrome-extension://${EXT_ID}/popup.html` },
    )
    await new Promise((r) => setTimeout(r, 10))
    const req = h.postedToNative.find((m) => m.type === 'get_state')
    h.emitNative({ type: 'state', reqId: req.reqId, ok: true, pairing: null, alreadyConnected: [], syncActive: false })
    const resp = await reqPromise

    expect(resp.syncActive).toBe(false)
    expect(h.storage.has('alcyrel_native_sync_v2')).toBe(false)
  })

  test('background.js does not let a stale get_state reply clobber a newer open_pair', async () => {
    const h = createBackgroundHarness()
    const uiStatePromise = h.sendRuntimeMessage(
      { type: 'ALCYREL_GET_UI_STATE' },
      { id: EXT_ID, url: `chrome-extension://${EXT_ID}/popup.html` },
    )
    await new Promise((r) => setTimeout(r, 10))
    const getStateReq = h.postedToNative.find((m) => m.type === 'get_state')
    expect(getStateReq).toBeDefined()

    // While get_state is still in flight, Alcyrel starts a new pairing session (pairId=60)
    h.emitNative({ type: 'open_pair', pairId: 60, platforms: ['youtube'], alreadyConnected: [] })
    await new Promise((r) => setTimeout(r, 10))
    const winId = h.createdWindows[0].id

    // Now the older get_state reply arrives with pairing: null
    h.emitNative({
      type: 'state',
      reqId: getStateReq.reqId,
      ok: true,
      pairing: null,
      alreadyConnected: [],
      syncActive: false,
    })
    const uiResp = await uiStatePromise
    expect(uiResp).toMatchObject({ ok: true, pairing: expect.objectContaining({ pairId: 60 }) })

    // Closing pair.html via X must still send pair_cancel(60)
    h.emitWindowRemoved(winId)
    await new Promise((r) => setTimeout(r, 10))
    expect(h.postedToNative.filter((m) => m.type === 'pair_cancel')).toEqual([
      expect.objectContaining({ type: 'pair_cancel', pairId: 60 }),
    ])
  })

  test('background.js does not send wildcard pair_cancel(null) for standalone popup cancel, and cancels unclaimed pair if dismissed submit is rejected', async () => {
    const h = createBackgroundHarness({
      cookiesByUrl: {
        'https://www.youtube.com/': [
          { name: 'SAPISID', value: 'tok', domain: '.youtube.com', path: '/', secure: true, httpOnly: false },
        ],
      },
    })

    // Standalone pair.html opened directly from popup (no pendingPair): clicking Cancel must not send pair_cancel(null)
    const cancelStandalone = await h.sendRuntimeMessage(
      { type: 'ALCYREL_CANCEL_PAIRING', pairId: null },
      { id: EXT_ID, tab: { id: 9 }, url: `chrome-extension://${EXT_ID}/pair.html` },
    )
    expect(cancelStandalone).toEqual({ ok: true })
    expect(h.postedToNative.filter((m) => m.type === 'pair_cancel')).toHaveLength(0)

    // Dismissed window during an in-flight submit that Rust rejects (ok: false) must clean up the unclaimed pairId
    h.emitNative({ type: 'open_pair', pairId: 77, platforms: ['youtube'], alreadyConnected: [] })
    await new Promise((r) => setTimeout(r, 10))
    const winId = h.createdWindows[0].id

    const submitPromise = h.sendRuntimeMessage(
      { type: 'ALCYREL_SUBMIT_PAIRING', pairId: 77, platforms: ['youtube'] },
      { id: EXT_ID, tab: { id: 10 }, url: `chrome-extension://${EXT_ID}/pair.html` },
    )
    await new Promise((r) => setTimeout(r, 10))
    const submitReq = h.postedToNative.find((m) => m.type === 'pair_submit')
    expect(submitReq).toMatchObject({ type: 'pair_submit', pairId: 77 })

    // User closes pair.html while submit is in flight -> no immediate cancel
    h.emitWindowRemoved(winId)
    await new Promise((r) => setTimeout(r, 10))
    expect(h.postedToNative.filter((m) => m.type === 'pair_cancel')).toHaveLength(0)

    // Rust rejects submit before claiming (e.g. another submit busy) -> background cleans up unclaimed 77
    h.emitNative({
      type: 'pair_result',
      reqId: submitReq.reqId,
      ok: false,
      error: 'Подключение уже выполняется. Подождите пару секунд.',
    })
    expect(await submitPromise).toMatchObject({ ok: false })
    await new Promise((r) => setTimeout(r, 10))
    expect(h.postedToNative.filter((m) => m.type === 'pair_cancel')).toEqual([
      expect.objectContaining({ type: 'pair_cancel', pairId: 77 }),
    ])
  })

  test('pair.js cancels pending auto-close timer when ALCYREL_PAIR_UPDATED reuses the window for a new session', () => {
    let activePairing: { pairId: number; platforms: string[] } | null = { pairId: 1, platforms: ['youtube'] }
    const h = createPairDomHarness((msg, cb) => {
      if (msg.type === 'ALCYREL_GET_UI_STATE') {
        cb({
          ok: true,
          appOnline: true,
          sessions: { youtube: true, vk: true, spotify: false, sc: false },
          alreadyConnected: [],
          pairing: activePairing,
        })
      } else if (msg.type === 'ALCYREL_SUBMIT_PAIRING') {
        activePairing = null
        cb({ ok: true, results: [{ platform: 'youtube', status: 'connected', accountName: 'Tester' }] })
      }
    })

    const confirmBtn = h.els.get('confirmBtn')!
    confirmBtn.click()
    expect(confirmBtn.textContent).toBe('Готово ✓')
    expect(h.isClosed()).toBe(false)

    // Before 1400ms auto-close elapses, a new open_pair reuses the window
    activePairing = { pairId: 2, platforms: ['vk'] }
    h.emitRuntimeMessage({ type: 'ALCYREL_PAIR_UPDATED' })

    // Running timers must NOT close the reused window!
    h.runTimers()
    expect(h.isClosed()).toBe(false)
    expect(confirmBtn.disabled).toBe(false)
    expect(confirmBtn.textContent).toBe('Подключить выбранные (1)')
  })

  test('pair.js reloads instead of auto-closing if ALCYREL_PAIR_UPDATED arrives while a submit is still in flight', () => {
    let activePairing: { pairId: number; platforms: string[] } | null = { pairId: 10, platforms: ['youtube'] }
    let pendingSubmitCb: ((resp: any) => void) | null = null
    const h = createPairDomHarness((msg, cb) => {
      if (msg.type === 'ALCYREL_GET_UI_STATE') {
        cb({
          ok: true,
          appOnline: true,
          sessions: { youtube: true, vk: true, spotify: false, sc: false },
          alreadyConnected: [],
          pairing: activePairing,
        })
      } else if (msg.type === 'ALCYREL_SUBMIT_PAIRING') {
        pendingSubmitCb = cb
      }
    })

    const confirmBtn = h.els.get('confirmBtn')!
    confirmBtn.click()
    expect(confirmBtn.disabled).toBe(true)
    expect(pendingSubmitCb).not.toBeNull()

    // New open_pair arrives while submit 10 is still awaiting Rust response
    activePairing = { pairId: 11, platforms: ['vk'] }
    h.emitRuntimeMessage({ type: 'ALCYREL_PAIR_UPDATED' })

    // Old submit 10 completes with connected > 0 -> must reload for pair 11 instead of scheduling auto-close
    pendingSubmitCb!({ ok: true, results: [{ platform: 'youtube', status: 'connected', accountName: 'Tester' }] })
    h.runTimers()
    expect(h.isClosed()).toBe(false)
    expect(confirmBtn.disabled).toBe(false)
    expect(confirmBtn.textContent).toBe('Подключить выбранные (1)')
  })

  test('pair.js enables Retry when offline, clears stale pairId on 0-connect retry, deduplicates focus+visibility, and locks button during auto-close', () => {
    const sent: any[] = []
    let online = false
    let ytSignedIn = false
    let activePairing: { pairId: number; platforms: string[] } | null = { pairId: 7, platforms: ['youtube'] }
    let submitCount = 0

    const h = createPairDomHarness((msg, cb) => {
      sent.push(msg)
      if (msg.type === 'ALCYREL_GET_UI_STATE') {
        cb({
          ok: true,
          appOnline: online,
          sessions: { youtube: ytSignedIn, vk: false, spotify: false, sc: false },
          alreadyConnected: [],
          pairing: online ? activePairing : null,
        })
      } else if (msg.type === 'ALCYREL_SUBMIT_PAIRING') {
        submitCount++
        activePairing = null
        if (submitCount === 1) {
          cb({ ok: true, results: [{ platform: 'youtube', status: 'not-signed-in' }] })
        } else {
          cb({ ok: true, results: [{ platform: 'youtube', status: 'connected', accountName: 'Tester' }] })
        }
      } else if (msg.type === 'ALCYREL_CANCEL_PAIRING') {
        activePairing = null
        cb({ ok: true })
      }
    })

    const confirmBtn = h.els.get('confirmBtn')!
    // Offline: button MUST stay enabled as «Повторить»
    expect(confirmBtn.disabled).toBe(false)
    expect(confirmBtn.textContent).toBe('Повторить')

    // Bring Alcyrel online and click Retry
    online = true
    confirmBtn.click()
    expect(confirmBtn.disabled).toBe(false)
    expect(confirmBtn.textContent).toBe('Подключить выбранные (1)')

    // First submit with 0 connected accounts sends pairId=7 and clears stale pairing
    confirmBtn.click()
    const firstSubmit = sent.filter((m) => m.type === 'ALCYREL_SUBMIT_PAIRING')[0]
    expect(firstSubmit).toMatchObject({ pairId: 7, platforms: ['youtube'] })
    expect(h.isClosed()).toBe(false)

    // User signs in on YouTube and returns to window: simultaneous focus + visibilitychange only triggers ONE refresh
    ytSignedIn = true
    const beforeFocusCalls = sent.filter((m) => m.type === 'ALCYREL_GET_UI_STATE').length
    h.fireFocus()
    h.fireVisibility()
    expect(sent.filter((m) => m.type === 'ALCYREL_GET_UI_STATE').length).toBe(beforeFocusCalls + 1)

    // Second submit sends pairId: null (not expired 7), succeeds, locks button in closing state («Готово ✓») and prevents double-submit
    confirmBtn.click()
    const secondSubmit = sent.filter((m) => m.type === 'ALCYREL_SUBMIT_PAIRING')[1]
    expect(secondSubmit).toMatchObject({ pairId: null, platforms: ['youtube'] })
    expect(confirmBtn.disabled).toBe(true)
    expect(confirmBtn.textContent).toBe('Готово ✓')
    confirmBtn.click()
    expect(submitCount).toBe(2)

    h.runTimers()
    expect(h.isClosed()).toBe(true)
  })

  test('popup.js renders neutral loading state before ALCYREL_GET_UI_STATE resolves (no offline flash)', () => {
    const els = new Map<string, FakeEl>([
      ['appStatus', new FakeEl('p')],
      ['connectBtn', new FakeEl('button')],
      ['openAppBtn', new FakeEl('button')],
      ['platforms', new FakeEl('div')],
    ])
    let pendingCb: ((resp: any) => void) | null = null
    const chrome = {
      runtime: {
        lastError: null,
        sendMessage: vi.fn((_msg: any, cb: (resp: any) => void) => {
          pendingCb = cb
        }),
      },
      tabs: { create: vi.fn() },
    }
    const document = {
      getElementById: (id: string) => els.get(id) ?? null,
      createElement: (tag: string) => new FakeEl(tag),
    }
    const code = readFileSync(resolve(EXT_DIR, 'popup.js'), 'utf8')
    vm.runInContext(code, vm.createContext({ chrome, document, window: { close: () => {} }, Set, Array }))

    // Initial state while querying Native Messaging: NOT offline!
    expect(els.get('appStatus')!.className).toBe('status')
    expect(els.get('connectBtn')!.disabled).toBe(true)

    pendingCb!({ ok: true, appOnline: true, sessions: { youtube: true }, syncActive: true, alreadyConnected: ['youtube'] })
    expect(els.get('appStatus')!.className).toBe('status online')
    expect(els.get('connectBtn')!.disabled).toBe(false)
  })

  test('background.js clears legacy v1.1 alarm and persists sync state before pushing YouTube sync on hello', async () => {
    const h = createBackgroundHarness({
      cookiesByUrl: {
        'https://www.youtube.com/': [
          { name: 'SAPISID', value: 'fresh-tok', domain: '.youtube.com', path: '/', secure: true, httpOnly: false },
        ],
      },
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(h.chrome.alarms.clear).toHaveBeenCalledWith('alcyrel-sync-heartbeat')
    expect(h.chrome.alarms.create).toHaveBeenCalledWith('alcyrel-native-heartbeat', { periodInMinutes: 1 })

    // Fresh reconnect where local storage has no sync key yet, but Alcyrel hello says syncActive + needSync
    h.emitNative({ type: 'hello', syncActive: true, needSync: true, alreadyConnected: ['youtube'], pairing: null })
    await new Promise((r) => setTimeout(r, 25))
    expect(h.storage.get('alcyrel_native_sync_v2')).toMatchObject({ enabled: true })
    const syncPush = h.postedToNative.find((m) => m.type === 'sync_push')
    expect(syncPush).toBeDefined()
    expect(syncPush.youtube).toHaveLength(1)
  })

  test('pair.js clears stale outcomes on window reuse and when user signs in on focus', () => {
    let ytSignedIn = false
    let activePairing: { pairId: number; platforms: string[] } | null = { pairId: 1, platforms: ['youtube'] }
    const h = createPairDomHarness((msg, cb) => {
      if (msg.type === 'ALCYREL_GET_UI_STATE') {
        cb({
          ok: true,
          appOnline: true,
          sessions: { youtube: ytSignedIn, vk: false, spotify: false, sc: false },
          alreadyConnected: [],
          pairing: activePairing,
        })
      } else if (msg.type === 'ALCYREL_SUBMIT_PAIRING') {
        activePairing = null
        cb({ ok: true, results: [{ platform: 'youtube', status: 'not-signed-in' }] })
      }
    })

    const list = h.els.get('list')!
    const feedback = h.els.get('feedback')!
    const confirmBtn = h.els.get('confirmBtn')!
    confirmBtn.click()
    expect(feedback.hidden).toBe(false)
    expect(list.children[0].children[1].children[1].textContent).toBe('Войдите на сайте в этом браузере')

    // User signs into YouTube and switches back to pair.html -> stale not-signed-in outcome and error banner clear
    ytSignedIn = true
    h.fireFocus()
    expect(feedback.hidden).toBe(true)
    expect(list.children[0].children[1].children[1].textContent).toBe('Вход в браузере найден')
  })

  test('pair.css has valid button font declarations (no broken font shorthand with inherit) and focus-visible rules', () => {
    const css = readFileSync(resolve(EXT_DIR, 'pair.css'), 'utf8')
    expect(css).not.toMatch(/font\s*:[^;]+\binherit\b/)
    expect(css).toContain(':focus-visible')
    expect(css).not.toContain('--accent2')
  })

  test('background.js recognizes modern SoundCloud secure.soundcloud.com web sessions', async () => {
    const h = createBackgroundHarness({
      cookiesByUrl: {
        'https://secure.soundcloud.com/': [
          { name: 'sc_session', value: 'opaque-modern-val', domain: 'secure.soundcloud.com', path: '/', secure: true, httpOnly: true },
        ],
      },
    })
    const reqPromise = h.sendRuntimeMessage(
      { type: 'ALCYREL_GET_UI_STATE' },
      { id: EXT_ID, url: `chrome-extension://${EXT_ID}/popup.html` },
    )
    await new Promise((r) => setTimeout(r, 10))
    const getStateReq = h.postedToNative.find((m) => m.type === 'get_state')
    expect(getStateReq).toBeDefined()
    h.emitNative({ type: 'state', reqId: getStateReq.reqId, ok: true, pairing: null, alreadyConnected: [], syncActive: false })
    const resp = await reqPromise
    expect(resp.ok).toBe(true)
    expect(resp.sessions.sc).toBe(true)
  })

  test('pair.js stays open on partial connect so user can inspect failures instead of auto-closing', () => {
    const h = createPairDomHarness((msg, cb) => {
      if (msg.type === 'ALCYREL_GET_UI_STATE') {
        cb({
          ok: true,
          appOnline: true,
          sessions: { youtube: true, spotify: true, vk: false, sc: false },
          alreadyConnected: [],
          pairing: { pairId: 9, platforms: ['youtube', 'spotify'] },
        })
      } else if (msg.type === 'ALCYREL_SUBMIT_PAIRING') {
        cb({
          ok: true,
          results: [
            { platform: 'youtube', status: 'connected', accountName: 'YT' },
            { platform: 'spotify', status: 'error', error: 'Требуется VPN' },
          ],
        })
      }
    })
    h.els.get('confirmBtn')!.click()
    h.runTimers()
    expect(h.isClosed()).toBe(false)
    expect(h.els.get('feedback')!.textContent).toContain('с ошибкой: 1')
  })

  test('background.js restores pairWindowId and pendingPair from chrome.storage.session after MV3 SW sleep', async () => {
    const sharedSession = new Map<string, any>()
    // 1. First SW instance receives open_pair and opens popup window
    const h1 = createBackgroundHarness({ sessionStorage: sharedSession })
    await new Promise((r) => setTimeout(r, 10))
    h1.emitNative({ type: 'open_pair', pairId: 77, platforms: ['youtube'], alreadyConnected: [] })
    await new Promise((r) => setTimeout(r, 15))
    expect(h1.createdWindows).toHaveLength(1)
    const winId = h1.createdWindows[0].id

    // 2. Simulate MV3 SW termination + cold wakeup with the same chrome.storage.session
    const h2 = createBackgroundHarness({ sessionStorage: sharedSession })
    await new Promise((r) => setTimeout(r, 10))
    // User closes the popup window after SW slept — h2 must hydrate pairWindowId/pendingPair and send pair_cancel!
    h2.emitWindowRemoved(winId)
    await new Promise((r) => setTimeout(r, 15))
    expect(h2.postedToNative.find((m) => m.type === 'pair_cancel')).toMatchObject({
      type: 'pair_cancel',
      pairId: 77,
    })
  })

  test('background.js backs off while Alcyrel is closed and recovers once cooldown expires (even without YT sync)', async () => {
    let now = 1_000_000
    const sharedSession = new Map<string, any>()
    const h = createBackgroundHarness({ sessionStorage: sharedSession, now: () => now })
    await new Promise((r) => setTimeout(r, 10))
    expect(h.chrome.runtime.connectNative).toHaveBeenCalledTimes(1)

    // Alcyrel is closed -> app_offline triggers 5-min backoff when sync is disabled
    h.emitNative({ type: 'app_offline' })
    await new Promise((r) => setTimeout(r, 10))
    const callsAfterOffline = h.chrome.runtime.connectNative.mock.calls.length

    // 1-minute alarm fires during cooldown -> must NOT spawn Alcyrel.exe
    now += 60_000
    h.emitAlarm('alcyrel-native-heartbeat')
    await new Promise((r) => setTimeout(r, 10))
    expect(h.chrome.runtime.connectNative).toHaveBeenCalledTimes(callsAfterOffline)

    // After 5-minute cooldown expires -> heartbeat probes again so pairing is never permanently dead
    now += 5 * 60_000
    h.emitAlarm('alcyrel-native-heartbeat')
    await new Promise((r) => setTimeout(r, 10))
    expect(h.chrome.runtime.connectNative).toHaveBeenCalledTimes(callsAfterOffline + 1)
  })
})
