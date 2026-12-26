import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useMenu } from './menu'
import { handleGlobalContextMenu } from './defaultContextMenu'

class FakeEl {
  tagName: string
  type = 'text'
  value = ''
  readOnly = false
  disabled = false
  isConnected = true
  maxLength = -1
  isContentEditable = false
  selectionStart: number | null = 0
  selectionEnd: number | null = 0
  events: string[] = []

  constructor(tagName = 'DIV') {
    this.tagName = tagName.toUpperCase()
  }

  closest(selector: string) {
    const parts = selector.split(',').map((s) => s.trim().toLowerCase())
    const tag = this.tagName.toLowerCase()
    if (parts.includes(tag)) return this
    if (this.isContentEditable && parts.some((p) => p.includes('contenteditable'))) return this
    return null
  }

  focus() {}

  select() {
    this.selectionStart = 0
    this.selectionEnd = this.value.length
  }

  setSelectionRange(start: number, end: number) {
    this.selectionStart = start
    this.selectionEnd = end
  }

  dispatchEvent(ev: Event) {
    this.events.push(ev.type)
    return true
  }
}

class FakeInput extends FakeEl {
  constructor() {
    super('INPUT')
  }
}

class FakeTextArea extends FakeEl {
  constructor() {
    super('TEXTAREA')
  }
}

function makeEvent(target: FakeEl, clientX = 120, clientY = 80, alreadyPrevented = false) {
  let defaultPrevented = alreadyPrevented
  return {
    target,
    clientX,
    clientY,
    get defaultPrevented() {
      return defaultPrevented
    },
    preventDefault() {
      defaultPrevented = true
    },
  } as unknown as MouseEvent
}

describe('handleGlobalContextMenu', () => {
  let selectedText = ''

  beforeEach(() => {
    selectedText = ''
    useMenu.getState().close()
    vi.stubGlobal('Element', FakeEl)
    vi.stubGlobal('HTMLElement', FakeEl)
    vi.stubGlobal('Node', FakeEl)
    vi.stubGlobal('HTMLInputElement', FakeInput)
    vi.stubGlobal('HTMLTextAreaElement', FakeTextArea)
    vi.stubGlobal('window', {
      getSelection: () => ({ toString: () => selectedText }),
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    useMenu.getState().close()
  })

  it('prevents native browser menu on ordinary elements without opening a menu', () => {
    const div = new FakeEl('DIV')
    const ev = makeEvent(div)

    handleGlobalContextMenu(ev)

    expect(ev.defaultPrevented).toBe(true)
    expect(useMenu.getState().open).toBe(false)
  })

  it('does not override a context menu already handled by a component', () => {
    const input = new FakeInput()
    useMenu.getState().show(10, 20, [{ label: 'Custom item' }])
    const ev = makeEvent(input, 50, 60, true)

    handleGlobalContextMenu(ev)

    expect(useMenu.getState().open).toBe(true)
    expect(useMenu.getState().items).toHaveLength(1)
    expect(useMenu.getState().items[0]?.label).toBe('Custom item')
  })

  it('opens an Alcyrel text editing menu for editable inputs and supports copy/paste/select-all', async () => {
    const input = new FakeInput()
    input.value = 'hello world'
    input.setSelectionRange(6, 11)

    const writeText = vi.fn().mockResolvedValue(undefined)
    const readText = vi.fn().mockResolvedValue('Alcyrel')
    vi.stubGlobal('navigator', { clipboard: { writeText, readText } })

    const ev = makeEvent(input, 140, 95)
    handleGlobalContextMenu(ev)

    expect(ev.defaultPrevented).toBe(true)
    const menu = useMenu.getState()
    expect(menu.open).toBe(true)
    expect(menu.x).toBe(140)
    expect(menu.y).toBe(95)

    const labels = menu.items.filter((i) => !i.separator).map((i) => i.label)
    expect(labels).toEqual(['Вырезать', 'Копировать', 'Вставить', 'Выделить всё'])

    const copyItem = menu.items.find((i) => i.label === 'Копировать')
    expect(copyItem?.disabled).toBeFalsy()
    copyItem?.onSelect?.()
    expect(writeText).toHaveBeenCalledWith('world')

    const pasteItem = menu.items.find((i) => i.label === 'Вставить')
    pasteItem?.onSelect?.()
    await Promise.resolve()
    await Promise.resolve()
    expect(input.value).toBe('hello Alcyrel')
    expect(input.events).toContain('input')

    const selectAllItem = menu.items.find((i) => i.label === 'Выделить всё')
    selectAllItem?.onSelect?.()
    expect(input.selectionStart).toBe(0)
    expect(input.selectionEnd).toBe('hello Alcyrel'.length)
  })

  it('disables cut and copy when an input has no selection, and disables cut/paste on readOnly inputs', () => {
    const input = new FakeInput()
    input.value = 'ABC-123'
    input.readOnly = true
    input.setSelectionRange(0, 0)

    handleGlobalContextMenu(makeEvent(input))

    const items = useMenu.getState().items
    expect(items.find((i) => i.label === 'Вырезать')?.disabled).toBe(true)
    expect(items.find((i) => i.label === 'Копировать')?.disabled).toBe(true)
    expect(items.find((i) => i.label === 'Вставить')?.disabled).toBe(true)
    expect(items.find((i) => i.label === 'Выделить всё')?.disabled).toBeFalsy()
  })

  it('opens a Copy menu when non-input text is selected on the clicked target, and ignores distant selections', () => {
    selectedText = 'ABCD-1234'
    const p = new FakeEl('P')
    const other = new FakeEl('DIV')
    vi.stubGlobal('window', {
      getSelection: () => ({
        toString: () => selectedText,
        containsNode: (node: unknown) => node === p,
      }),
    })
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })

    // Right-clicking outside the selection should not pop up a stray Copy menu.
    handleGlobalContextMenu(makeEvent(other, 10, 10))
    expect(useMenu.getState().open).toBe(false)

    const ev = makeEvent(p, 200, 150)
    handleGlobalContextMenu(ev)

    expect(ev.defaultPrevented).toBe(true)
    const menu = useMenu.getState()
    expect(menu.open).toBe(true)
    expect(menu.items.map((i) => i.label)).toEqual(['Копировать'])
    menu.items[0]?.onSelect?.()
    expect(writeText).toHaveBeenCalledWith('ABCD-1234')
  })

  it('honors input maxLength and ignores disconnected inputs after async paste', async () => {
    const input = new FakeInput()
    input.value = '12'
    input.maxLength = 5
    input.setSelectionRange(2, 2)

    let resolveClip!: (v: string) => void
    const readText = vi.fn(() => new Promise<string>((r) => { resolveClip = r }))
    vi.stubGlobal('navigator', { clipboard: { readText } })

    handleGlobalContextMenu(makeEvent(input))
    useMenu.getState().items.find((i) => i.label === 'Вставить')?.onSelect?.()
    resolveClip('3456789')
    await Promise.resolve()
    await Promise.resolve()
    expect(input.value).toBe('12345')

    // Disconnected input must not be mutated after paste resolves
    const gone = new FakeInput()
    gone.value = 'old'
    gone.setSelectionRange(0, 3)
    const readText2 = vi.fn(() => new Promise<string>((r) => { resolveClip = r }))
    vi.stubGlobal('navigator', { clipboard: { readText: readText2 } })
    handleGlobalContextMenu(makeEvent(gone))
    useMenu.getState().items.find((i) => i.label === 'Вставить')?.onSelect?.()
    gone.isConnected = false
    resolveClip('new')
    await Promise.resolve()
    await Promise.resolve()
    expect(gone.value).toBe('old')
  })
})
