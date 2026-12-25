import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, test } from 'vitest'
import { Button, IconButton } from './controls'
import { readTipText } from './Hint'
import { ProxyAddress } from '../pages/NetworkSettings'

function walkTsx(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkTsx(full, out)
    else if (full.endsWith('.tsx') && !full.endsWith('.test.tsx')) out.push(full)
  }
  return out
}

/**
 * Balanced JSX opening-tag scanner that handles `=>` and nested `{...}` / string literals
 * so a `title=` placed after an inline arrow handler cannot slip past a naive regex.
 */
function findNativeTitleAttributes(content: string): { line: number; tag: string }[] {
  const hits: { line: number; tag: string }[] = []
  let i = 0
  const n = content.length
  while (i < n) {
    const ch = content[i]
    if (ch === '/' && content[i + 1] === '/') {
      const nl = content.indexOf('\n', i)
      i = nl === -1 ? n : nl + 1
      continue
    }
    if (ch === '/' && content[i + 1] === '*') {
      const end = content.indexOf('*/', i + 2)
      i = end === -1 ? n : end + 2
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch
      i++
      while (i < n && content[i] !== q) {
        if (content[i] === '\\') i++
        i++
      }
      i++
      continue
    }
    if (ch === '<' && /[a-z]/.test(content[i + 1] ?? '')) {
      const prev = i > 0 ? content[i - 1] : ''
      if (/[A-Za-z0-9_$\])]/.test(prev)) {
        i++
        continue
      }
      const start = i
      let j = i + 1
      while (j < n && /[a-z0-9-]/.test(content[j]!)) j++
      const tag = content.slice(i + 1, j)
      if (!/[\s/>]/.test(content[j] ?? '')) {
        i++
        continue
      }
      if (tag === 'title') {
        hits.push({ line: content.slice(0, start).split('\n').length, tag })
      }
      let braceDepth = 0
      let hasTitleAttr = false
      while (j < n) {
        const c = content[j]
        if (braceDepth === 0) {
          if (c === '>') {
            j++
            break
          }
          if (c === '"' || c === "'") {
            const q = c
            j++
            while (j < n && content[j] !== q) {
              if (content[j] === '\\') j++
              j++
            }
            j++
            continue
          }
          if (c === '{') {
            braceDepth = 1
            j++
            continue
          }
          if (
            content.startsWith('title', j) &&
            !/[A-Za-z0-9_-]/.test(content[j - 1] ?? '') &&
            /^\s*=/.test(content.slice(j + 5, j + 12))
          ) {
            hasTitleAttr = true
          }
        } else {
          if (c === '"' || c === "'" || c === '`') {
            const q = c
            j++
            while (j < n && content[j] !== q) {
              if (content[j] === '\\') j++
              j++
            }
            j++
            continue
          }
          if (c === '{') braceDepth++
          else if (c === '}') braceDepth--
        }
        j++
      }
      if (hasTitleAttr) {
        hits.push({ line: content.slice(0, start).split('\n').length, tag })
      }
      i = j
      continue
    }
    i++
  }
  return hits
}

describe('Alcyrel themed tooltips and sidebar action polish', () => {
  test('the proxy field conceals credentials and its reveal button uses only the themed hint', () => {
    const html = renderToStaticMarkup(createElement(ProxyAddress, {
      label: 'Адрес прокси', placeholder: 'Общий адрес', value: 'http://user:secret@host:80',
      disabled: false, invalid: false, onChange: () => {},
    }))
    expect(html).toContain('type="password"')
    expect(html).toContain('data-tip="Показать адрес"')
    expect(html).not.toMatch(/\btitle=|(?:aria-label|data-tip)="[^"]*(?:user|secret)/)
  })

  test('IconButton and Button emit data-tip instead of native OS title attributes', () => {
    const iconHtml = renderToStaticMarkup(createElement(IconButton, { label: 'Настройки', children: 'gear' }))
    expect(iconHtml).toContain('aria-label="Настройки"')
    expect(iconHtml).toContain('data-tip="Настройки"')
    expect(iconHtml).not.toMatch(/\btitle=/)

    const customIconHtml = renderToStaticMarkup(
      createElement(IconButton, { label: 'Повтор', title: 'Повтор трека', children: 'repeat' }),
    )
    expect(customIconHtml).toContain('aria-label="Повтор"')
    expect(customIconHtml).toContain('data-tip="Повтор трека"')
    expect(customIconHtml).not.toMatch(/\btitle=/)

    const btnHtml = renderToStaticMarkup(
      createElement(Button, { title: 'Сохранить в библиотеку', children: 'Сохранить' }),
    )
    expect(btnHtml).toContain('data-tip="Сохранить в библиотеку"')
    expect(btnHtml).not.toMatch(/\btitle=/)
  })

  test('readTipText suppresses tooltips for disabled, expanded, or blank elements', () => {
    const fakeEl = (attrs: Record<string, string | null>, disabled = false) => {
      const el = Object.create(HTMLElement.prototype) as HTMLElement & { disabled?: boolean }
      el.disabled = disabled
      el.hasAttribute = (k: string) => (k === 'disabled' ? disabled : attrs[k] != null)
      el.getAttribute = (k: string) => attrs[k] ?? null
      return el
    }
    const prevHtmlEl = globalThis.HTMLElement
    if (typeof globalThis.HTMLElement === 'undefined') {
      ;(globalThis as unknown as { HTMLElement: unknown }).HTMLElement = class {}
    }
    try {
      expect(readTipText(fakeEl({ 'data-tip': '  Повторов  ' }))).toBe('Повторов')
      expect(readTipText(fakeEl({ 'data-tip': '   ' }))).toBeNull()
      expect(readTipText(fakeEl({ 'data-tip': 'Меню', 'aria-expanded': 'true' }))).toBeNull()
      expect(readTipText(fakeEl({ 'data-tip': 'Настройки' }, true))).toBeNull()
    } finally {
      ;(globalThis as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement = prevHtmlEl
    }
  })

  test('no native HTML or SVG title attributes remain in any UI component', () => {
    // Sanity-check scanner catches title= placed after an inline arrow function containing `>`
    expect(
      findNativeTitleAttributes('<button onClick={() => x > 1} title="leak">x</button>'),
    ).toEqual([{ line: 1, tag: 'button' }])

    const srcDir = fileURLToPath(new URL('..', import.meta.url))
    const offenders: string[] = []
    for (const file of walkTsx(srcDir)) {
      const content = readFileSync(file, 'utf8')
      for (const hit of findNativeTitleAttributes(content)) {
        offenders.push(`${relative(srcDir, file)}:${hit.line} <${hit.tag}>`)
      }
    }
    expect(offenders).toEqual([])
  })

  test('TooltipHost is mounted in all desktop UI entry roots', () => {
    for (const rel of [
      '../app/App.tsx',
      '../quicksearch/QuickSearchApp.tsx',
      '../tray/TrayApp.tsx',
      '../island/IslandApp.tsx',
    ]) {
      const src = readFileSync(new URL(rel, import.meta.url), 'utf8')
      expect(src).toContain('<TooltipHost />')
    }
  })

  test('Sidebar gear and Telegram plane react to hover and keyboard focus', () => {
    const sidebarTsx = readFileSync(new URL('../app/Sidebar.tsx', import.meta.url), 'utf8')
    const sidebarCss = readFileSync(new URL('../app/Sidebar.module.css', import.meta.url), 'utf8')
    expect(sidebarTsx).toContain('className={s.settingsBtn}')
    expect(sidebarCss).toMatch(/\.settingsBtn:is\(:hover,\s*:focus-visible\)\s+svg\s*\{[^}]*transform:\s*rotate\(/s)
    expect(sidebarTsx).toContain('className={s.telegramBtn}')
    expect(sidebarCss).toMatch(/:global\(html:not\(\[data-low-power\]\)\)\s+\.telegramBtn:is\(:hover,\s*:focus-visible\)\s+svg\s*\{[^}]*transform:\s*translate\(/s)
  })
})
