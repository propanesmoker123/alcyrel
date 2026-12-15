import { describe, expect, it } from 'vitest'
import main from '../../src-tauri/capabilities/main.json'
import island from '../../src-tauri/capabilities/island.json'
import search from '../../src-tauri/capabilities/search.json'
import tray from '../../src-tauri/capabilities/tray.json'
import showcase from '../../src-tauri/tauri.showcase.conf.json'
import production from '../../src-tauri/tauri.conf.json'

const views = { main, island, tray, search }
const grants = (view: keyof typeof views) => views[view].permissions.map((p) => typeof p === 'string' ? p : p.identifier)

describe('Windows capabilities', () => {
  for (const view of Object.keys(views) as (keyof typeof views)[]) {
    it(view + ': one local webview, named events and no implicit plugin bundles', () => {
      const access = grants(view)
      expect(views[view].webviews).toEqual([view])
      expect(views[view]).not.toHaveProperty('remote')
      expect(new Set(access).size).toBe(access.length)
      expect(access.some((p) => p.endsWith(':default'))).toBe(false)
      expect(access.filter((p) => p.startsWith('core:event:')).sort()).toEqual([
        'core:event:allow-emit-to', 'core:event:allow-listen', 'core:event:allow-unlisten',
      ])
      if (view !== 'main') {
        expect(access.some((p) => p.includes(':') && !p.startsWith('core:event:') &&
          !(view === 'island' && ['core:window:allow-start-dragging', 'core:window:allow-internal-toggle-maximize'].includes(p)))).toBe(false)
      }
    })
  }

  it('keeps titlebar, visibility, display selection, saved settings and separate updater operations', () => {
    const access = grants('main')
    expect(access).toEqual(expect.arrayContaining([
      'core:app:allow-version', 'core:resources:allow-close', 'core:window:allow-internal-toggle-maximize',
      'core:window:allow-toggle-maximize', 'core:window:allow-is-maximized', 'core:window:allow-start-dragging',
      'core:window:allow-available-monitors', 'core:window:allow-is-visible', 'core:window:allow-is-minimized',
      'core:window:allow-is-focused', 'core:window:allow-show', 'core:window:allow-unminimize', 'core:window:allow-set-focus',
      'global-shortcut:allow-register', 'global-shortcut:allow-unregister-all', 'process:allow-restart',
    ]))
    expect(access.filter((p) => p.startsWith('store:')).sort()).toEqual([
      'store:allow-get', 'store:allow-load', 'store:allow-save', 'store:allow-set',
    ])
    expect(access.filter((p) => p.startsWith('updater:')).sort()).toEqual([
      'updater:allow-check', 'updater:allow-download', 'updater:allow-install',
    ])
  })

  it('keeps the offline documentation window separate and read-only', () => {
    const { security, windows } = showcase.app
    expect(showcase.identifier).not.toBe(production.identifier)
    expect(windows).toEqual([])
    expect(security.assetProtocol).toEqual({ enable: false, scope: [] })
    expect(showcase.build.devUrl).toBeNull()
    expect(showcase.bundle.active).toBe(false)
    expect(security.csp).toContain("default-src 'none'")
    expect(security.csp).not.toMatch(/https:|wss:|unsafe-eval/)
    expect(security.capabilities).toHaveLength(1)
    expect(security.capabilities[0].windows).toEqual(['showcase'])
    expect([...security.capabilities[0].permissions].sort()).toEqual([
      'core:event:allow-listen', 'core:event:allow-unlisten',
      'core:window:allow-is-fullscreen', 'core:window:allow-is-maximized',
    ])
  })
})
