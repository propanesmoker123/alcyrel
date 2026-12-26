import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const cssPath = resolve(import.meta.dirname, 'DownloadTray.module.css')
const tsxPath = resolve(import.meta.dirname, 'DownloadTray.tsx')

function blockFor(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))
  return match?.[1] ?? ''
}

describe('DownloadTray overflow containment', () => {
  it('constrains every grid container inside .tray so long track names never overflow the frame', () => {
    const css = readFileSync(cssPath, 'utf8')
    const tray = blockFor(css, '.tray')
    const tracks = blockFor(css, '.tracks')
    const item = blockFor(css, '.item')
    const itemRow = blockFor(css, '.itemRow')
    const barTrack = blockFor(css, '.barTrack')
    const trackName = blockFor(css, '.trackName')

    expect(tray).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)/)
    expect(tray).toMatch(/overflow:\s*hidden/)
    expect(tracks).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)/)
    expect(tracks).toMatch(/min-width:\s*0/)
    expect(item).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)/)
    expect(item).toMatch(/min-width:\s*0/)
    expect(itemRow).toMatch(/min-width:\s*0/)
    expect(barTrack).toMatch(/width:\s*100%/)
    expect(trackName).toMatch(/overflow:\s*hidden/)
    expect(trackName).toMatch(/text-overflow:\s*ellipsis/)
    expect(trackName).toMatch(/white-space:\s*nowrap/)
  })

  it('clamps progress bar width to 100% max in DownloadTray.tsx', () => {
    const tsx = readFileSync(tsxPath, 'utf8')
    expect(tsx).toMatch(/Math\.min\(100,\s*Math\.max\(/)
  })
})
