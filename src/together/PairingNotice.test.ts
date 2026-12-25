import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test, vi } from 'vitest'
import { PairingNotice } from './PairingNotice'
import { PairingProgress } from './PairingProgress'
import type { PairingTask } from './pairingTask'

const state = vi.hoisted(() => ({ task: null as PairingTask | null, inPanel: false, nowPlaying: false, reviewOpen: false }))
vi.mock('./pairingTask', () => ({ usePairingTask: () => state, cancelPairing: vi.fn(), confirmPairing: vi.fn() }))
vi.mock('../app/ui', () => ({ useUi: (select: (ui: typeof state) => boolean) => select(state) }))
vi.mock('./LinkFriends', () => ({ Avatar: () => null }))

const person = { me: 1, friend: { id: 2, name: 'Мария', canSeeAudio: true } }
const notice = () => renderToStaticMarkup(createElement(PairingNotice))
const progress = (task: PairingTask) => renderToStaticMarkup(createElement(PairingProgress, { task, hide: vi.fn() }))

test('waiting and cancellation are separate choices, only a pending comparison needs a notice', () => {
  state.task = { ...person, phase: 'waiting' }
  expect(notice()).toBe('')
  const waiting = progress(state.task)
  expect(waiting).toContain('Ждать в фоне')
  expect(waiting).toContain('Отмена')
  expect(waiting).not.toContain('Цифры совпадают')

  state.task = { ...person, phase: 'compare', digits: '012345' }
  const html = notice()
  expect(html).toContain('Мария')
  expect(html).toContain('Сверить цифры')
  expect(html).not.toMatch(/012|345|Цифры совпадают/)
  expect(progress(state.task)).toContain('012 345')

  state.reviewOpen = true
  expect(notice()).toContain('012 345')
  expect(notice()).toContain('Цифры совпадают')
  state.reviewOpen = false

  state.inPanel = true
  expect(notice()).toBe('')
  state.nowPlaying = true
  expect(notice()).toContain('Сверить цифры')
  state.task = { ...person, phase: 'confirmed', digits: '012345' }
  expect(notice()).toBe('')
  state.task = null
  expect(notice()).toBe('')
})
