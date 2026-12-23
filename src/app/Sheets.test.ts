import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, test, vi } from 'vitest'
import { useDevices } from '../connect/devices'
import { openDevicesPanel } from '../connect/DevicesPanel'
import { buildFeedItems, useNotifications } from '../lib/notifications'
import { useUpdates } from '../lib/updates'
import { Sheets } from './Sheets'
import { useSheet } from './sheetStore'

vi.mock('../player/engine', () => ({ engine: {} }))
vi.mock('../player/store', () => ({ usePlayer: Object.assign(() => null, { getState: () => ({ current: null }) }) }))

const initialSheet = { ...useSheet.getInitialState() }
const initialNotifications = { ...useNotifications.getInitialState() }
const initialDevices = { ...useDevices.getInitialState() }
const initialUpdates = { ...useUpdates.getInitialState() }

// Server rendering reads Zustand's initial snapshot rather than the live state.
function renderSheet() {
  Object.assign(useSheet.getInitialState(), useSheet.getState())
  Object.assign(useNotifications.getInitialState(), useNotifications.getState())
  Object.assign(useDevices.getInitialState(), useDevices.getState())
  Object.assign(useUpdates.getInitialState(), useUpdates.getState())
  return renderToStaticMarkup(createElement(Sheets))
}

afterEach(() => {
  Object.assign(useSheet.getInitialState(), initialSheet)
  Object.assign(useNotifications.getInitialState(), initialNotifications)
  Object.assign(useDevices.getInitialState(), initialDevices)
  Object.assign(useUpdates.getInitialState(), initialUpdates)
  useSheet.setState(initialSheet, true)
  useNotifications.setState(initialNotifications, true)
  useDevices.setState(initialDevices, true)
  useUpdates.setState(initialUpdates, true)
})

test('the bell opens Updates first even when the only item is an unread reply', () => {
  const items = buildFeedItems({
    currentVersion: '1.0.0', announcements: [], releases: [],
    replies: [{ id: 'a', reportId: 'b', reportMessage: '', message: 'Спасибо за отзыв!', kind: 'idea', createdAt: 1 }],
  })
  useNotifications.setState({ items, lastCheckedAt: Date.now() })
  useNotifications.getState().openSheet()
  const html = renderSheet()
  const tabs = html.match(/<button[^>]*role="tab"[^>]*>.*?<\/button>/g) ?? []
  expect(tabs).toHaveLength(2)
  expect(tabs[0]).toContain('Обновления')
  expect(tabs[0]).toContain('aria-selected="true"')
  expect(tabs[1]).toContain('Ответы')
  expect(tabs[1]).toContain('Новых: 1')
  expect(html).toContain('Новых обновлений нет')
  expect(html).toContain('Обратная связь')
})

test('the player device action shows the phone sync notice without starting the linking flow', () => {
  openDevicesPanel()
  const html = renderSheet()
  expect(html).toContain('Синхронизация с телефонами')
  expect(html).toContain('Понятно')
  expect(html).not.toContain('QR-код')
  expect(html).not.toContain('<input')
})

test('openDevicesPanel opens the live DevicesList when pairing is configured, and stays on preview for an unpaired pending code', () => {
  useDevices.setState({ code: 'K7QM-2XFD-9WRA-HT4C', paired: false, name: 'ПК', devices: {} })
  openDevicesPanel()
  expect(useSheet.getState().sheet?.kind).toBe('devices-preview')

  useDevices.setState({
    code: 'K7QM-2XFD-9WRA-HT4C',
    paired: true,
    name: 'ПК',
    devices: {
      phone1: {
        id: 'phone1',
        seen: Date.now(),
        lastPlaying: Date.now(),
        presence: {
          name: 'Pixel 9',
          platform: 'android',
          track: null,
          position: 0,
          duration: 0,
          playing: false,
          since: 0,
          volume: 0.8,
          shuffle: false,
          repeat: 'off',
          queue: { pos: 0, total: 0 },
        },
      },
    },
  })
  openDevicesPanel()
  expect(useSheet.getState().sheet?.kind).toBe('devices')
  const html = renderSheet()
  expect(html).toContain('ПК · это устройство')
  expect(html).toContain('Pixel 9')
  expect(html).toContain('Связать ещё')
})

test('Notifications offers retry-install when the latest update failed to install', () => {
  const items = buildFeedItems(
    {
      currentVersion: '0.4.2',
      announcements: [],
      replies: [],
      releases: [{ version: '0.4.3', title: 'Alcyrel 0.4.3', url: 'https://github.com/example/releases/v0.4.3', notes: 'Fix bugs', publishedAt: '2026-12-22T00:00:00Z' }],
    },
    { phase: 'error', version: '0.4.3', notes: 'Fix bugs' },
  )
  useNotifications.setState({ items, lastCheckedAt: Date.now() })
  useUpdates.setState({ phase: 'error', version: '0.4.3', error: 'Ошибка загрузки' })
  useNotifications.getState().openSheet()
  const html = renderSheet()
  expect(html).toContain('Повторить установку')
})
