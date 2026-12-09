import React, { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { queryClient } from '../app/queryClient'
import { applySpotifyBrowserReturned, SpotifyBrowserAccount, useSpotifyBrowserAccount } from './SpotifyBrowserAccount'

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('../lib/tauri', () => ({ invoke, isTauri: () => true }))

const disconnected = { available: true, user: null }
const connected = { available: true, user: { name: 'Алекс' } }

describe('Spotify browser account', () => {
  beforeEach(() => {
    invoke.mockReset()
    queryClient.clear()
    useSpotifyBrowserAccount.setState({ status: null, busy: null, checking: false, checkFailed: false, error: null, libraryRevision: 0 })
  })

  test('the optional browser library does not start without a configured Client ID', async () => {
    invoke.mockResolvedValueOnce({ available: false, user: null })
    const { refresh, run } = useSpotifyBrowserAccount.getState()
    await refresh()
    await run('connect')
    expect(invoke.mock.calls).toEqual([['spotify_browser', { request: { kind: 'status' } }]])
  })

  test('renders no website shortcut when browser authorization is unavailable', () => {
    const syncSpy = vi.spyOn(React, 'useSyncExternalStore').mockImplementation((_subscribe, getSnapshot) => getSnapshot())
    try {
      useSpotifyBrowserAccount.setState({ status: { available: false, user: null } })
      expect(renderToStaticMarkup(createElement(SpotifyBrowserAccount, { signIn: true }))).toBe('')
    } finally {
      syncSpy.mockRestore()
    }
  })

  test('shares one status request and restores the account', async () => {
    invoke.mockResolvedValue(connected)
    const { refresh } = useSpotifyBrowserAccount.getState()
    await Promise.all([refresh(), refresh()])
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(useSpotifyBrowserAccount.getState().status).toEqual(connected)
  })

  test('keeps a configured section visible when status restoration fails and allows retry', async () => {
    invoke.mockResolvedValueOnce({ ...disconnected, error: 'private error' }).mockResolvedValueOnce(connected)
    const { refresh } = useSpotifyBrowserAccount.getState()
    await refresh()
    expect(useSpotifyBrowserAccount.getState()).toMatchObject({ status: disconnected, checkFailed: true, error: 'Не удалось проверить подключение Spotify.' })
    await refresh()
    expect(useSpotifyBrowserAccount.getState()).toMatchObject({ status: connected, checkFailed: false, error: null })
  })

  test('ignores a late approval after cancellation', async () => {
    useSpotifyBrowserAccount.setState({ status: disconnected })
    let approve!: (value: typeof connected) => void
    invoke.mockReturnValueOnce(new Promise((resolve) => { approve = resolve })).mockResolvedValueOnce(disconnected)
    const { run } = useSpotifyBrowserAccount.getState()
    const pending = run('connect')
    expect(useSpotifyBrowserAccount.getState().busy).toBe('connect')
    await run('cancel')
    approve(connected)
    await pending

    expect(invoke.mock.calls).toEqual([
      ['spotify_browser', { request: { kind: 'connect' } }],
      ['spotify_browser', { request: { kind: 'cancel' } }],
    ])
    expect(useSpotifyBrowserAccount.getState()).toMatchObject({ status: disconnected, busy: null, error: null })
  })

  test('disconnect removes the browser library but leaves the in-app player library alone', async () => {
    useSpotifyBrowserAccount.setState({ status: connected })
    const browserLibrary = ['spotify-browser', 'library', 0, 'tracks']
    queryClient.setQueryData(browserLibrary, ['browser track'])
    queryClient.setQueryData(['sp-likes'], ['in-app track'])
    invoke.mockResolvedValue(disconnected)

    await useSpotifyBrowserAccount.getState().run('disconnect')
    expect(useSpotifyBrowserAccount.getState().status).toEqual(disconnected)
    expect(queryClient.getQueryData(browserLibrary)).toBeUndefined()
    expect(queryClient.getQueryData(['sp-likes'])).toEqual(['in-app track'])
  })

  test('reports connection errors without displaying raw IPC content while preserving port-busy messages', async () => {
    useSpotifyBrowserAccount.setState({ status: disconnected })
    invoke.mockRejectedValueOnce(new Error('raw provider exception'))

    await useSpotifyBrowserAccount.getState().run('connect')
    expect(useSpotifyBrowserAccount.getState()).toMatchObject({
      status: disconnected,
      busy: null,
      error: 'Не удалось подключить Spotify. Повторите вход в системном браузере.',
    })

    const portBusy = 'Порт 8767 занят. Освободите его и повторите вход в Spotify.'
    invoke.mockRejectedValueOnce(portBusy)
    await useSpotifyBrowserAccount.getState().run('connect')
    expect(useSpotifyBrowserAccount.getState()).toMatchObject({
      status: disconnected,
      busy: null,
      error: portBusy,
    })
  })

  test('tracks browser-returned confirmation only during an active connect attempt', async () => {
    useSpotifyBrowserAccount.setState({ status: disconnected, busy: null, returned: false })
    applySpotifyBrowserReturned()
    expect(useSpotifyBrowserAccount.getState().returned).toBe(false)

    let approve!: (value: typeof connected) => void
    invoke.mockReturnValueOnce(new Promise((resolve) => { approve = resolve }))
    const pending = useSpotifyBrowserAccount.getState().run('connect')
    expect(useSpotifyBrowserAccount.getState()).toMatchObject({ busy: 'connect', returned: false })

    applySpotifyBrowserReturned()
    expect(useSpotifyBrowserAccount.getState().returned).toBe(true)

    approve(connected)
    await pending
    expect(useSpotifyBrowserAccount.getState()).toMatchObject({ status: connected, busy: null, returned: false })
  })

  test('renders a waiting spinner in browser-pending status text before and after browser return', () => {
    const syncSpy = vi
      .spyOn(React, 'useSyncExternalStore')
      .mockImplementation((_subscribe, getSnapshot) => getSnapshot())
    try {
      useSpotifyBrowserAccount.setState({ status: disconnected, busy: 'connect', returned: false })
      const waitingMarkup = renderToStaticMarkup(createElement(SpotifyBrowserAccount))
      expect(waitingMarkup).toContain('role="status"')
      expect(waitingMarkup).toContain('role="progressbar"')
      expect(waitingMarkup).toContain('Подтвердите доступ в браузере. Alcyrel откроется автоматически.')

      useSpotifyBrowserAccount.setState({ status: disconnected, busy: 'connect', returned: true })
      const returnedMarkup = renderToStaticMarkup(createElement(SpotifyBrowserAccount))
      expect(returnedMarkup).toContain('role="status"')
      expect(returnedMarkup).toContain('role="progressbar"')
      expect(returnedMarkup).toContain('Проверяем аккаунт Spotify…')
    } finally {
      syncSpy.mockRestore()
    }
  })
})
