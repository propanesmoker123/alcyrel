import { beforeEach, describe, expect, test, vi } from 'vitest'

const h = vi.hoisted(() => ({
  runCommand: vi.fn(),
  back: vi.fn(),
  forward: vi.fn(),
  push: vi.fn(),
  toggleNowPlaying: vi.fn(),
  nowPlaying: false,
  current: null as unknown,
}))

vi.mock('../player/commands', () => ({ runCommand: h.runCommand }))
vi.mock('../player/store', () => ({ usePlayer: { getState: () => ({ current: h.current }) } }))
vi.mock('./library', () => ({ toggleLibrary: vi.fn() }))
vi.mock('./router', () => ({ useRouter: { getState: () => ({ back: h.back, forward: h.forward, push: h.push }) } }))
vi.mock('./ui', () => ({ useUi: { getState: () => ({ nowPlaying: h.nowPlaying, toggleFullscreen: vi.fn(), toggleNowPlaying: h.toggleNowPlaying }) } }))

class FakeElement {
  matchesSet: Set<string>
  attrs: Set<string>
  isContentEditable = false
  inert = false
  constructor(selectors: string[] = [], attrs: string[] = []) {
    this.matchesSet = new Set(selectors)
    this.attrs = new Set(attrs)
  }
  hasAttribute(name: string) {
    return this.attrs.has(name)
  }
  closest(selector: string) {
    const parts = selector.split(',').map((s) => s.trim())
    return parts.some((p) => this.matchesSet.has(p)) ? this : null
  }
}

beforeEach(() => {
  vi.stubGlobal('Element', FakeElement)
  vi.stubGlobal('HTMLElement', FakeElement)
  vi.stubGlobal('Node', FakeElement)
  h.runCommand.mockClear()
  h.back.mockClear()
  h.forward.mockClear()
  h.push.mockClear()
  h.toggleNowPlaying.mockClear()
  h.nowPlaying = false
  h.current = null
})

import { handleShortcutKeydown, shouldIgnorePlaybackShortcut } from './shortcuts'

function keyEvent(code: string, key: string, target: FakeElement | null, extra: Partial<KeyboardEvent> = {}): KeyboardEvent {
  return {
    code,
    key,
    target,
    defaultPrevented: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    preventDefault: vi.fn(),
    ...extra,
  } as unknown as KeyboardEvent
}

describe('in-window shortcuts target isolation', () => {
  test('ignores Space and unmodified arrows on interactive controls and inside modal dialogs', () => {
    const cancelBtnInModal = new FakeElement(['button', '[role="dialog"]'])
    const switchEl = new FakeElement(['[role="switch"]'])
    const sliderEl = new FakeElement(['[role="slider"]'])
    const bodyEl = new FakeElement([])

    expect(shouldIgnorePlaybackShortcut(cancelBtnInModal as unknown as EventTarget)).toBe(true)
    expect(shouldIgnorePlaybackShortcut(switchEl as unknown as EventTarget)).toBe(true)
    expect(shouldIgnorePlaybackShortcut(sliderEl as unknown as EventTarget)).toBe(true)
    expect(shouldIgnorePlaybackShortcut(bodyEl as unknown as EventTarget)).toBe(false)

    const modalSpace = keyEvent('Space', ' ', cancelBtnInModal)
    handleShortcutKeydown(modalSpace)
    expect(modalSpace.preventDefault).not.toHaveBeenCalled()
    expect(h.runCommand).not.toHaveBeenCalled()

    const switchSpace = keyEvent('Space', ' ', switchEl)
    handleShortcutKeydown(switchSpace)
    expect(switchSpace.preventDefault).not.toHaveBeenCalled()
    expect(h.runCommand).not.toHaveBeenCalled()

    const sliderArrow = keyEvent('ArrowRight', 'ArrowRight', sliderEl)
    handleShortcutKeydown(sliderArrow)
    expect(sliderArrow.preventDefault).not.toHaveBeenCalled()
    expect(h.runCommand).not.toHaveBeenCalled()

    const bodySpace = keyEvent('Space', ' ', bodyEl)
    handleShortcutKeydown(bodySpace)
    expect(bodySpace.preventDefault).toHaveBeenCalled()
    expect(h.runCommand).toHaveBeenCalledWith({ type: 'toggle' }, expect.any(Object))
  })

  test('ignores playback shortcuts when an aria-modal dialog is open even if focus is on body', () => {
    const bodyEl = new FakeElement([])
    vi.stubGlobal('document', {
      querySelector: (sel: string) => (sel === '[aria-modal="true"]' ? new FakeElement(['[aria-modal="true"]']) : null),
    })
    try {
      const space = keyEvent('Space', ' ', bodyEl)
      handleShortcutKeydown(space)
      expect(space.preventDefault).not.toHaveBeenCalled()
      expect(h.runCommand).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  test('allows playback shortcuts inside Now Playing sheet while still blocking real overlay modals', () => {
    const nowPlayingSheet = new FakeElement(['[role="dialog"]', '[aria-modal="true"]'], ['data-now-playing'])
    const nestedDialog = new FakeElement(['[role="dialog"]', '[aria-modal="true"]'])
    vi.stubGlobal('document', {
      querySelectorAll: (sel: string) => (sel === '[aria-modal="true"]' ? [nowPlayingSheet] : []),
    })
    try {
      const space = keyEvent('Space', ' ', nowPlayingSheet)
      handleShortcutKeydown(space)
      expect(space.preventDefault).toHaveBeenCalled()
      expect(h.runCommand).toHaveBeenCalledWith({ type: 'toggle' }, expect.any(Object))

      h.runCommand.mockClear()
      const arrow = keyEvent('ArrowRight', 'ArrowRight', nowPlayingSheet)
      handleShortcutKeydown(arrow)
      expect(arrow.preventDefault).toHaveBeenCalled()
      expect(h.runCommand).toHaveBeenCalledWith({ type: 'seekBy', value: 5 }, expect.any(Object))

      // A nested modal (e.g. CoverViewer / PassageDialog / Sheet) on top of Now Playing MUST still block playback shortcuts
      h.runCommand.mockClear()
      vi.stubGlobal('document', {
        querySelectorAll: (sel: string) => (sel === '[aria-modal="true"]' ? [nowPlayingSheet, nestedDialog] : []),
      })
      const blocked = keyEvent('Space', ' ', nestedDialog)
      handleShortcutKeydown(blocked)
      expect(blocked.preventDefault).not.toHaveBeenCalled()
      expect(h.runCommand).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  test('Ctrl+F suppresses native find even with missing code, Russian layout, or open Now Playing', () => {
    const bodyEl = new FakeElement([])
    const focus = vi.fn()
    vi.stubGlobal('document', {
      querySelectorAll: () => [],
      getElementById: (id: string) => (id === 'global-search' ? { focus } : null),
    })
    try {
      // Synthetic automation event with empty code and key='f'
      const autoF = keyEvent('', 'f', bodyEl, { ctrlKey: true })
      handleShortcutKeydown(autoF)
      expect(autoF.preventDefault).toHaveBeenCalled()
      expect(focus).toHaveBeenCalledTimes(1)

      // Russian layout 'а'
      const ruF = keyEvent('', 'а', bodyEl, { ctrlKey: true })
      handleShortcutKeydown(ruF)
      expect(ruF.preventDefault).toHaveBeenCalled()
      expect(focus).toHaveBeenCalledTimes(2)

      // Synthetic Windows VK_F (keyCode 70) with empty code and control key value
      const vkF = Object.assign(keyEvent('', '\x06', bodyEl, { ctrlKey: true }), { keyCode: 70 })
      handleShortcutKeydown(vkF)
      expect(vkF.preventDefault).toHaveBeenCalled()
      expect(focus).toHaveBeenCalledTimes(3)

      // While Now Playing is open, still calls preventDefault so WebView2 find bar cannot appear
      h.nowPlaying = true
      const inNp = keyEvent('KeyF', 'f', bodyEl, { ctrlKey: true })
      handleShortcutKeydown(inNp)
      expect(inNp.preventDefault).toHaveBeenCalled()
      expect(focus).toHaveBeenCalledTimes(3)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  test('Q and L do nothing when no track is selected, and toggle panels once a track exists', () => {
    const bodyEl = new FakeElement([])
    const qEmpty = keyEvent('KeyQ', 'q', bodyEl)
    const lEmpty = keyEvent('KeyL', 'l', bodyEl)
    handleShortcutKeydown(qEmpty)
    handleShortcutKeydown(lEmpty)
    expect(qEmpty.preventDefault).not.toHaveBeenCalled()
    expect(lEmpty.preventDefault).not.toHaveBeenCalled()
    expect(h.toggleNowPlaying).not.toHaveBeenCalled()

    h.current = { key: '1_1' }
    const qLive = keyEvent('KeyQ', 'q', bodyEl)
    handleShortcutKeydown(qLive)
    expect(qLive.preventDefault).toHaveBeenCalled()
    expect(h.toggleNowPlaying).toHaveBeenCalledWith('queue')
  })
})
