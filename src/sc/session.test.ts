import { beforeEach, describe, expect, test, vi } from 'vitest'
import { queryClient } from '../app/queryClient'
import { getScMeId } from './api'
import { applyBrowserHandoff, applyBrowserReturned, applyLoginFailed, applyLoginGuidance, applyStatus, initScSession, unplayableHint, useScSession } from './session'
import type { Track } from '../vk/models'

beforeEach(() => {
  queryClient.clear()
  useScSession.setState({ phase: 'checking', user: null, browser: false, browserAvailable: false, browserPending: false, signingIn: false, error: null, loginGuidance: null })
})

describe('SoundCloud session in the UI', () => {
  test('signing in sets the user, clears prior error, and sets who likes are for', () => {
    useScSession.setState({ signingIn: true, error: 'Previous error' })
    applyStatus({ state: 'signed-in', user: { id: 7, name: 'n' } })
    const s = useScSession.getState()
    expect(s.phase).toBe('signed-in')
    expect(s.user?.id).toBe(7)
    expect(s.signingIn).toBe(false)
    expect(s.error).toBeNull()
    expect(getScMeId()).toBe(7)
  })

  test('signing out drops SoundCloud data only', () => {
    applyStatus({ state: 'signed-in', user: { id: 7, name: 'n' } })
    queryClient.setQueryData(['sc-likes', 7], { items: [] })
    queryClient.setQueryData(['tracks', 1], { items: [] })
    applyStatus({ state: 'signed-out' })
    expect(queryClient.getQueryData(['sc-likes', 7])).toBeUndefined()
    expect(queryClient.getQueryData(['tracks', 1])).toBeDefined()
    expect(useScSession.getState().user).toBeNull()
    expect(getScMeId()).toBe(0)
  })

  test('a closed login window ends signing in without an error', () => {
    useScSession.setState({ signingIn: true })
    applyLoginFailed({ message: '', cancelled: true })
    expect(useScSession.getState()).toMatchObject({ signingIn: false, error: null })
  })

  test('switching accounts removes the previous account data', () => {
    applyStatus({ state: 'signed-in', user: { id: 7, name: 'Previous' } })
    queryClient.setQueryData(['sc-likes', 7], { items: [] })
    queryClient.setQueryData(['tracks', 1], { items: [] })

    applyStatus({ state: 'signed-in', user: { id: 8, name: 'Current' } })

    expect(queryClient.getQueryData(['sc-likes', 7])).toBeUndefined()
    expect(queryClient.getQueryData(['tracks', 1])).toBeDefined()
    expect(getScMeId()).toBe(8)
  })

  test('an expired background session keeps the interactive sign-in in progress', () => {
    useScSession.setState({ phase: 'checking', signingIn: true })

    applyStatus({ state: 'signed-out' })

    expect(useScSession.getState()).toMatchObject({ phase: 'signed-out', signingIn: true })
  })

  test('a failed sign-in says why', () => {
    applyLoginFailed({ message: 'X', cancelled: false })
    expect(useScSession.getState().error).toBe('X')
    applyLoginFailed({ message: '', cancelled: false })
    expect(useScSession.getState().error).toBe('Не получилось войти в SoundCloud')
  })

  test('Google guidance keeps the in-app SoundCloud login alive and clears after success', () => {
    useScSession.setState({ phase: 'signed-out', signingIn: true })
    const message = 'Продолжите вход по почте.'
    applyLoginGuidance({ message })
    expect(useScSession.getState()).toMatchObject({ phase: 'signed-out', signingIn: true, error: null, loginGuidance: message })
    applyStatus({ state: 'signed-in', user: { id: 7, name: 'n' } })
    applyLoginGuidance({ message })
    expect(useScSession.getState()).toMatchObject({ phase: 'signed-in', signingIn: false, loginGuidance: null })
  })

  test('login() surfaces sc_login invoke errors instead of failing silently', async () => {
    const tauri = await import('../lib/tauri')
    const tauriSpy = vi.spyOn(tauri, 'isTauri').mockReturnValue(true)
    const invokeSpy = vi.spyOn(tauri, 'invoke').mockRejectedValueOnce('WebView2 failed to open')
    try {
      await useScSession.getState().login()
      expect(useScSession.getState().signingIn).toBe(false)
      expect(useScSession.getState().error).toBe('WebView2 failed to open')
    } finally {
      invokeSpy.mockRestore()
      tauriSpy.mockRestore()
    }
  })

  test('browser login waits for a verified SoundCloud profile', async () => {
    const tauri = await import('../lib/tauri')
    let complete!: (value: unknown) => void
    const invoke = vi.spyOn(tauri, 'invoke').mockImplementationOnce(() => new Promise((resolve) => { complete = resolve }))
    try {
      applyStatus({ state: 'signed-out', browserAvailable: true })
      const pending = useScSession.getState().loginInBrowser()
      expect(invoke).toHaveBeenCalledWith('sc_browser_login')
      expect(useScSession.getState()).toMatchObject({ phase: 'signed-out', browserPending: true, user: null })
      applyBrowserReturned()
      expect(useScSession.getState()).toMatchObject({ phase: 'signed-out', loginGuidance: 'Проверяем аккаунт SoundCloud…', user: null })
      applyBrowserReturned(false)
      expect(useScSession.getState()).toMatchObject({ phase: 'signed-out', loginGuidance: null, user: null })
      applyBrowserReturned(true)
      expect(useScSession.getState()).toMatchObject({ phase: 'signed-out', loginGuidance: 'Проверяем аккаунт SoundCloud…', user: null })
      complete({ state: 'signed-in', browser: true, browserAvailable: true, user: { id: 8, name: 'listener' } })
      await pending
      expect(useScSession.getState()).toMatchObject({ phase: 'signed-in', browser: true, browserPending: false, loginGuidance: null, user: { id: 8 } })
    } finally {
      invoke.mockRestore()
    }
  })

  test('isolated browser login commits full api-v2 session when browser flag is false', async () => {
    const tauri = await import('../lib/tauri')
    const invoke = vi.spyOn(tauri, 'invoke').mockResolvedValueOnce({
      state: 'signed-in',
      browser: false,
      browserAvailable: true,
      user: { id: 99, name: 'ext_listener' },
    })
    try {
      applyStatus({ state: 'signed-out', browserAvailable: true })
      await useScSession.getState().loginInBrowser()
      expect(invoke).toHaveBeenCalledWith('sc_browser_login')
      expect(useScSession.getState()).toMatchObject({
        phase: 'signed-in',
        browser: false,
        browserAvailable: true,
        browserPending: false,
        loginGuidance: null,
        user: { id: 99, name: 'ext_listener' },
      })
      expect(getScMeId()).toBe(99)
    } finally {
      invoke.mockRestore()
    }
  })

  test('cancelled browser sign-in ignores a late success from that click', async () => {
    const tauri = await import('../lib/tauri')
    let complete!: (value: unknown) => void
    const invoke = vi.spyOn(tauri, 'invoke').mockImplementationOnce(() => new Promise((resolve) => { complete = resolve })).mockResolvedValueOnce(undefined)
    try {
      applyStatus({ state: 'signed-out', browserAvailable: true })
      const pending = useScSession.getState().loginInBrowser()
      applyBrowserReturned()
      await useScSession.getState().cancelBrowserLogin()
      expect(invoke).toHaveBeenCalledWith('sc_browser_cancel')
      applyBrowserReturned()
      complete({ state: 'signed-in', browser: true, user: { id: 8, name: 'listener' } })
      await pending
      expect(useScSession.getState()).toMatchObject({ phase: 'signed-out', browserPending: false, loginGuidance: null, user: null })
    } finally {
      invoke.mockRestore()
    }
  })

  test('initScSession still applies browserAvailable from sc_status when an early status update arrives during startup', async () => {
    const tauri = await import('../lib/tauri')
    const { EV } = await import('../lib/events')
    const tauriSpy = vi.spyOn(tauri, 'isTauri').mockReturnValue(true)
    const listeners = new Map<string, (e: { payload: unknown }) => void>()
    const listenSpy = vi.spyOn(tauri, 'listen').mockImplementation(async (event, cb) => {
      listeners.set(event, cb as (e: { payload: unknown }) => void)
      // Simulate an early sc:status event (without browserAvailable) firing during listener setup.
      if (event === EV.scStatus) {
        ;(cb as (e: { payload: unknown }) => void)({ payload: { state: 'signed-out' } })
      }
      return () => {
        listeners.delete(event)
      }
    })
    const invokeSpy = vi.spyOn(tauri, 'invoke').mockResolvedValueOnce({ state: 'checking', browserAvailable: true })
    try {
      await initScSession()
      expect(invokeSpy).toHaveBeenCalledWith('sc_status')
      expect(useScSession.getState()).toMatchObject({ phase: 'signed-out', browserAvailable: true })
    } finally {
      invokeSpy.mockRestore()
      listenSpy.mockRestore()
      tauriSpy.mockRestore()
    }

    // Also cover a newer status event arriving while sc_status is already in flight.
    useScSession.setState({ phase: 'checking', user: null, browser: false, browserAvailable: false })
    let resolveStatus!: (value: unknown) => void
    const tauriSpy2 = vi.spyOn(tauri, 'isTauri').mockReturnValue(true)
    const listenSpy2 = vi.spyOn(tauri, 'listen').mockImplementation(async (event, cb) => {
      listeners.set(event, cb as (e: { payload: unknown }) => void)
      return () => {
        listeners.delete(event)
      }
    })
    const invokeSpy2 = vi.spyOn(tauri, 'invoke').mockImplementationOnce(() => new Promise((resolve) => { resolveStatus = resolve }))
    try {
      const startup = initScSession()
      await vi.waitFor(() => expect(resolveStatus).toBeDefined())
      listeners.get(EV.scStatus)?.({ payload: { state: 'signed-in', user: { id: 42, name: 'early' } } })
      resolveStatus({ state: 'signed-out', browserAvailable: true })
      await startup
      expect(useScSession.getState()).toMatchObject({
        phase: 'signed-in',
        user: { id: 42, name: 'early' },
        browserAvailable: true,
      })
    } finally {
      invokeSpy2.mockRestore()
      listenSpy2.mockRestore()
      tauriSpy2.mockRestore()
    }
  })
  test('Google handoff transitions from in-app signingIn to browserPending and clears cleanly on done/error', () => {
    useScSession.setState({ phase: 'signed-out', signingIn: true, browserPending: false, error: null, loginGuidance: null })
    applyBrowserHandoff({ state: 'started' })
    expect(useScSession.getState()).toMatchObject({
      signingIn: false,
      browserPending: true,
      error: null,
    })
    expect(useScSession.getState().loginGuidance).toContain('Google')

    applyBrowserHandoff({ state: 'done' })
    expect(useScSession.getState()).toMatchObject({
      browserPending: false,
      loginGuidance: null,
      error: null,
    })

    // Stale error after handoff already ended is ignored.
    applyBrowserHandoff({ state: 'error', message: 'stale' })
    expect(useScSession.getState().error).toBeNull()

    applyBrowserHandoff({ state: 'started' })
    applyBrowserHandoff({ state: 'error', message: 'Браузер не найден' })
    expect(useScSession.getState()).toMatchObject({
      browserPending: false,
      loginGuidance: null,
      error: 'Браузер не найден',
    })
  })
})

test('an unplayable SoundCloud row says how to play it', () => {
  const t = { service: 'sc', id: 1, ownerId: 2, key: 'sc_1', artist: 'A', title: 'T', duration: 1, urlFetchedAt: 0, explicit: false, artists: [], playable: false, hasLyrics: false, liked: false } as Track
  expect(unplayableHint(t, 'signed-out')).toBe('Войдите в SoundCloud, чтобы слушать')
  expect(unplayableHint(t, 'signed-in')).toBe('Доступно только в SoundCloud')
  expect(unplayableHint({ ...t, playable: true }, 'signed-out')).toBeUndefined()
  expect(unplayableHint({ ...t, service: undefined }, 'signed-out')).toBeUndefined()
})

describe('SoundCloud UI ordering and retry', () => {
  test('a failed status refresh cannot undo a more recent window result', async () => {
    const tauri = await import('../lib/tauri')
    const desktop = vi.spyOn(tauri, 'isTauri').mockReturnValue(true)
    let finish!: (state: unknown) => void
    const invoke = vi.spyOn(tauri, 'invoke').mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    try {
      const pending = useScSession.getState().refresh()
      desktop.mockReturnValue(false)
      applyStatus({ state: 'signed-in', user: { id: 7, name: 'demo' } })
      finish({ state: 'signed-out' })
      await pending
      applyLoginFailed({ cancelled: false, message: 'Previous window' })
      expect(useScSession.getState()).toMatchObject({ phase: 'signed-in', user: { id: 7 }, error: null })
    } finally { desktop.mockRestore(); invoke.mockRestore() }
  })

  test('closing before the profile is confirmed leaves an actionable retry', async () => {
    const tauri = await import('../lib/tauri')
    const invoke = vi.spyOn(tauri, 'invoke').mockResolvedValueOnce({ state: 'signed-out' })
      .mockResolvedValueOnce({ state: 'signed-in', user: { id: 23, name: 'demo' } })
    useScSession.setState({ phase: 'signed-out', browserAvailable: true })
    try {
      await useScSession.getState().loginInBrowser()
      expect(useScSession.getState()).toMatchObject({ phase: 'signed-out', browserPending: false, error: expect.stringContaining('не подтвердил') })
      await useScSession.getState().loginInBrowser()
      expect(useScSession.getState()).toMatchObject({ phase: 'signed-in', user: { id: 23 }, error: null })
    } finally { invoke.mockRestore() }
  })

  test('unavailable or expired login never shows the raw technical payload', () => {
    useScSession.setState({ phase: 'signed-out', signingIn: true })
    applyLoginFailed({ cancelled: false, message: 'expired' })
    expect(useScSession.getState().error).toContain('истекло')
    applyLoginFailed({ cancelled: false, message: 'service error: {field: 42}' })
    expect(useScSession.getState().error).toBe('Не получилось войти в SoundCloud')
    applyLoginFailed({ cancelled: true, message: 'closed' })
    expect(useScSession.getState()).toMatchObject({ signingIn: false, loginGuidance: null, error: null })
  })
})
