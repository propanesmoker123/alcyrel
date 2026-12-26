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

test('pairing shows a clear 4-digit anti-spoofing safety code with explicit confirmation', () => {
  state.task = { ...person, phase: 'waiting' }
  expect(notice()).toBe('')
  const waiting = progress(state.task)
  expect(waiting).toContain('Ждать в фоне')
  expect(waiting).toContain('Отмена')
  expect(waiting).not.toContain('Подтвердить')

  state.task = { ...person, phase: 'compare', digits: '482193' }
  const collapsed = notice()
  expect(collapsed).toContain('Мария')
  expect(collapsed).toContain('Проверить код')
  // Collapsed toast never leaks digits before opening the review dialog
  expect(collapsed).not.toContain('4821')

  const compareView = progress(state.task)
  expect(compareView).toContain('Код защиты от подмены')
  expect(compareView).toContain('4821')
  expect(compareView).not.toContain('482193')
  expect(compareView).toContain('Подтвердить')
  expect(compareView).toContain('никуда вводить не нужно')

  state.reviewOpen = true
  const expanded = notice()
  expect(expanded).toContain('Подтверждение сопряжения')
  expect(expanded).toContain('4821')
  expect(expanded).toContain('Подтвердить')
  state.reviewOpen = false

  state.inPanel = true
  expect(notice()).toBe('')
  state.nowPlaying = true
  expect(notice()).toContain('Проверить код')

  state.task = { ...person, phase: 'confirmed', digits: '482193' }
  expect(notice()).toBe('')
  expect(progress(state.task)).toContain('Ждём, пока друг нажмёт «Подтвердить»')

  state.inPanel = false
  state.nowPlaying = false
  state.task = null
  expect(notice()).toBe('')
})
