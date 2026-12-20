import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, test, vi } from 'vitest'
import { openDevicesPanel } from '../connect/DevicesPanel'
import { buildFeedItems, useNotifications } from '../lib/notifications'
import { Sheets } from './Sheets'
import { useSheet } from './sheetStore'

vi.mock('../player/engine', () => ({ engine: {} }))
vi.mock('../player/store', () => ({ usePlayer: Object.assign(() => null, { getState: () => ({ current: null }) }) }))

const initialSheet = { ...useSheet.getInitialState() }
const initialNotifications = { ...useNotifications.getInitialState() }

// Server rendering reads Zustand's initial snapshot rather than the live state.
function renderSheet() {
  Object.assign(useSheet.getInitialState(), useSheet.getState())
  Object.assign(useNotifications.getInitialState(), useNotifications.getState())
  return renderToStaticMarkup(createElement(Sheets))
}

afterEach(() => {
  Object.assign(useSheet.getInitialState(), initialSheet)
  Object.assign(useNotifications.getInitialState(), initialNotifications)
  useSheet.setState(initialSheet, true)
  useNotifications.setState(initialNotifications, true)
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
