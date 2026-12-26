import { Clipboard, Copy, Scissors, TextSelect } from 'lucide-react'
import { createElement } from 'react'
import { invoke, isTauri } from '../lib/tauri'
import { showMenu, type MenuItem } from './menu'

type TextControl = HTMLInputElement | HTMLTextAreaElement

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
])

function isTextControl(el: Element | null): el is TextControl {
  if (!el) return false
  if (typeof HTMLTextAreaElement !== 'undefined' && el instanceof HTMLTextAreaElement) return true
  if (typeof HTMLInputElement !== 'undefined' && el instanceof HTMLInputElement) {
    return !NON_TEXT_INPUT_TYPES.has((el.type || 'text').toLowerCase())
  }
  return false
}

function setControlValue(el: TextControl, nextValue: string) {
  const proto =
    typeof HTMLTextAreaElement !== 'undefined' && el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : typeof HTMLInputElement !== 'undefined'
        ? HTMLInputElement.prototype
        : undefined
  const nativeSetter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : undefined
  if (nativeSetter) nativeSetter.call(el, nextValue)
  else el.value = nextValue
  const ev = typeof Event === 'function' ? new Event('input', { bubbles: true }) : ({ type: 'input' } as Event)
  el.dispatchEvent(ev)
}

function replaceSelection(el: TextControl, text: string) {
  if (el.isConnected === false || el.readOnly || el.disabled) return
  const start = el.selectionStart ?? el.value.length
  const end = el.selectionEnd ?? start
  let insert = text
  if (typeof el.maxLength === 'number' && el.maxLength >= 0) {
    const remaining = Math.max(0, el.maxLength - (el.value.length - (end - start)))
    insert = insert.slice(0, remaining)
  }
  const next = el.value.slice(0, start) + insert + el.value.slice(end)
  const caret = start + insert.length
  setControlValue(el, next)
  try {
    el.focus()
    el.setSelectionRange(caret, caret)
  } catch {
    // Some input types (e.g. number) disallow setSelectionRange.
  }
}

function selectedControlText(el: TextControl): string {
  const start = el.selectionStart
  const end = el.selectionEnd
  if (start === null || end === null || end <= start) return ''
  return el.value.slice(start, end)
}

function writeClipboard(text: string) {
  if (!text) return
  void navigator?.clipboard?.writeText?.(text)?.catch(() => {})
}

async function readClipboard(): Promise<string | null> {
  if (isTauri()) {
    try {
      const native = await invoke<string | null>('clipboard_read_text')
      if (typeof native === 'string') return native
    } catch {
      // Fall back to navigator.clipboard if native command is unavailable.
    }
  }
  try {
    const text = await navigator?.clipboard?.readText?.()
    return typeof text === 'string' ? text : null
  } catch {
    return null
  }
}

function buildInputMenu(el: TextControl): MenuItem[] {
  const selection = selectedControlText(el)
  const hasSelection = selection.length > 0
  const isPassword = 'type' in el && (el.type || '').toLowerCase() === 'password'
  const editable = !el.readOnly && !el.disabled
  const hasText = el.value.length > 0

  return [
    {
      label: 'Вырезать',
      shortcut: 'Ctrl+X',
      icon: createElement(Scissors, { size: 15, strokeWidth: 1.9 }),
      disabled: !editable || !hasSelection || isPassword,
      onSelect: () => {
        if (!editable || !hasSelection || isPassword) return
        writeClipboard(selection)
        replaceSelection(el, '')
      },
    },
    {
      label: 'Копировать',
      shortcut: 'Ctrl+C',
      icon: createElement(Copy, { size: 15, strokeWidth: 1.9 }),
      disabled: !hasSelection || isPassword,
      onSelect: () => {
        if (!hasSelection || isPassword) return
        writeClipboard(selection)
      },
    },
    {
      label: 'Вставить',
      shortcut: 'Ctrl+V',
      icon: createElement(Clipboard, { size: 15, strokeWidth: 1.9 }),
      disabled: !editable,
      onSelect: () => {
        if (!editable) return
        void readClipboard().then((clip) => {
          if (typeof clip === 'string' && clip.length > 0) {
            replaceSelection(el, clip)
          }
        })
      },
    },
    { separator: true },
    {
      label: 'Выделить всё',
      shortcut: 'Ctrl+A',
      icon: createElement(TextSelect, { size: 15, strokeWidth: 1.9 }),
      disabled: !hasText,
      onSelect: () => {
        el.focus()
        el.select()
      },
    },
  ]
}

/**
 * Suppresses the native WebView2 browser context menu ("Save / Reload / Print / Inspect")
 * everywhere in Alcyrel while preserving themed Alcyrel text actions on inputs and selections.
 * Runs in bubble phase so component-specific `onContextMenu` handlers always take precedence.
 */
export function handleGlobalContextMenu(e: MouseEvent): void {
  if (e.defaultPrevented) return
  e.preventDefault()

  const rawTarget = e.target
  const targetNode = typeof Node !== 'undefined' && rawTarget instanceof Node ? rawTarget : null
  const targetEl =
    typeof Element !== 'undefined' && rawTarget instanceof Element
      ? rawTarget
      : targetNode?.parentElement ?? null

  const control = targetEl?.closest('input, textarea') ?? null
  if (isTextControl(control)) {
    showMenu(e, buildInputMenu(control))
    return
  }

  const sel = typeof window !== 'undefined' ? window.getSelection?.() : null
  const selection = sel?.toString()?.trim() ?? ''
  if (selection) {
    // Only offer Copy when right-clicking on or inside the active selection.
    if (targetNode && typeof sel?.containsNode === 'function' && !sel.containsNode(targetNode, true)) {
      return
    }
    showMenu(e, [
      {
        label: 'Копировать',
        shortcut: 'Ctrl+C',
        icon: createElement(Copy, { size: 15, strokeWidth: 1.9 }),
        onSelect: () => writeClipboard(selection),
      },
    ])
  }
}
