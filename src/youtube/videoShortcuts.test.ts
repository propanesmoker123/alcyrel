import { describe, expect, test } from 'vitest'
import {
  formatPlaybackSpeedLabel,
  resolveActiveVideoFormat,
  resolveVideoStageKeyAction,
} from './videoShortcuts'

describe('resolveVideoStageKeyAction', () => {
  test('maps T/Е to theater, F/А to fullscreen, C/С to captions, and M/Ь to mute', () => {
    expect(resolveVideoStageKeyAction({ key: 't' })).toBe('theater')
    expect(resolveVideoStageKeyAction({ key: 'T' })).toBe('theater')
    expect(resolveVideoStageKeyAction({ key: 'е' })).toBe('theater')
    expect(resolveVideoStageKeyAction({ key: 'Е' })).toBe('theater')
    expect(resolveVideoStageKeyAction({ key: 'f' })).toBe('fullscreen')
    expect(resolveVideoStageKeyAction({ key: 'А' })).toBe('fullscreen')
    expect(resolveVideoStageKeyAction({ key: 'c' })).toBe('captions')
    expect(resolveVideoStageKeyAction({ key: 'С' })).toBe('captions')
    expect(resolveVideoStageKeyAction({ key: 'm' })).toBe('mute')
    expect(resolveVideoStageKeyAction({ key: 'Ь' })).toBe('mute')
  })

  test('ignores modified keys, prevented events, and editable targets', () => {
    expect(resolveVideoStageKeyAction({ key: 't', ctrlKey: true })).toBeNull()
    expect(resolveVideoStageKeyAction({ key: 't', metaKey: true })).toBeNull()
    expect(resolveVideoStageKeyAction({ key: 't', altKey: true })).toBeNull()
    expect(resolveVideoStageKeyAction({ key: 't', defaultPrevented: true })).toBeNull()
    expect(resolveVideoStageKeyAction({ key: 't', target: { tagName: 'INPUT' } })).toBeNull()
    expect(resolveVideoStageKeyAction({ key: 'c', target: { tagName: 'TEXTAREA' } })).toBeNull()
    expect(resolveVideoStageKeyAction({ key: 'c', target: { isContentEditable: true } })).toBeNull()
  })
})

describe('resolveActiveVideoFormat & formatPlaybackSpeedLabel', () => {
  const formats = [
    { qualityLabel: '2160p', height: 2160, fps: 30, url: 'http://ytstream.localhost/yt/stream/q2160' },
    { qualityLabel: '1080p', height: 1080, fps: 30, url: 'http://ytstream.localhost/yt/stream/q1080' },
    { qualityLabel: '720p', height: 720, fps: 30, url: 'http://ytstream.localhost/yt/stream/q720' },
    { qualityLabel: '360p', height: 360, fps: 30, url: 'http://ytstream.localhost/yt/stream/q360' },
  ]

  test('picks auto stream when preference is auto, and exact or nearest lower height when manual', () => {
    const autoPick = resolveActiveVideoFormat(formats, 'http://ytstream.localhost/yt/stream/q1080', '1080p', 'auto')
    expect(autoPick.url).toBe('http://ytstream.localhost/yt/stream/q1080')
    expect(autoPick.summaryLabel).toBe('Автонастройка (1080p)')
    expect(autoPick.badge).toBe('HD')

    const pick4k = resolveActiveVideoFormat(formats, 'http://ytstream.localhost/yt/stream/q1080', '1080p', 2160)
    expect(pick4k.url).toBe('http://ytstream.localhost/yt/stream/q2160')
    expect(pick4k.summaryLabel).toBe('2160p')
    expect(pick4k.badge).toBe('4K')

    // Requesting 480p falls back to nearest <= 480p (360p)
    const pick480 = resolveActiveVideoFormat(formats, 'http://ytstream.localhost/yt/stream/q1080', '1080p', 480)
    expect(pick480.url).toBe('http://ytstream.localhost/yt/stream/q360')
    expect(pick480.summaryLabel).toBe('360p')
    expect(pick480.badge).toBeNull()
  })

  test('formats playback speed labels in Russian YouTube style', () => {
    expect(formatPlaybackSpeedLabel(1)).toBe('Обычная')
    expect(formatPlaybackSpeedLabel(1.25)).toBe('1.25x')
    expect(formatPlaybackSpeedLabel(0.5)).toBe('0.5x')
  })
})
