import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, test, vi } from 'vitest'

vi.mock('../lib/useStill', () => ({ useStill: () => false }))

vi.mock('../lib/windowVisibility', () => ({
  useWindowVisibility: (selector: (s: { visible: boolean }) => unknown) => selector({ visible: true }),
}))

vi.mock('../player/store', () => ({
  usePlayer: (selector: (s: { isPlaying: boolean; current: null; duration: number }) => unknown) =>
    selector({ isPlaying: false, current: null, duration: 0 }),
}))

vi.mock('../spotify/runtime', () => ({
  useSpotify: (selector: (s: { owner: boolean; playing: boolean; track: null }) => unknown) =>
    selector({ owner: false, playing: false, track: null }),
}))

import { NowPlayingBackdrop, PresetLayer } from './Wallpaper'

describe('Wallpaper PresetLayer preview vs off-screen pausing', () => {
  test('the visible player backdrop drifts while both playback sources are paused', () => {
    const visible = renderToStaticMarkup(createElement(NowPlayingBackdrop))
    expect(visible).toContain('data-player="true"')
    expect(visible).not.toContain('data-resting')
    expect(visible).not.toContain('data-paused')
    const hidden = renderToStaticMarkup(createElement(NowPlayingBackdrop, { active: false }))
    expect(hidden).toContain('data-resting="true"')
    expect(hidden).toContain('data-paused="true"')
  })

  test('player backdrop uses a single motion-safe surface, independent from other wallpapers', () => {
    const html = renderToStaticMarkup(createElement(NowPlayingBackdrop, { animated: false }))
    expect(html).toContain('data-static="true"')
    expect(html).toContain('data-resting="true"')
    expect(html).not.toContain('<i ')
    expect(html).not.toContain('<img')
    expect(renderToStaticMarkup(createElement(NowPlayingBackdrop, { enabled: false }))).toBe('')
  })

  test('static swatch preview stays visible (no data-paused) while freezing animations via data-static', () => {
    const html = renderToStaticMarkup(createElement(PresetLayer, { preset: 'dusk', animated: false }))
    expect(html).toContain('data-static="true"')
    expect(html).not.toContain('data-paused')
  })

  test('off-screen PresetLayer sets data-paused so hidden surfaces are skipped', () => {
    const html = renderToStaticMarkup(createElement(PresetLayer, { preset: 'dusk', active: false }))
    expect(html).toContain('data-paused="true"')
  })
})
