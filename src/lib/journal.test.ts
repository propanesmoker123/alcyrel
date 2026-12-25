import { describe, expect, it } from 'vitest'
import {
  collectDiagnosticsContext,
  formatDiagnosticsContext,
  registerDiagnosticsProvider,
  sanitizeLogMessage,
} from './journal'

describe('sanitizeLogMessage', () => {
  it('redacts bearer tokens, URL query strings, credentials, and key=value secrets', () => {
    expect(sanitizeLogMessage('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig')).not.toContain('eyJhbGci')
    expect(sanitizeLogMessage('failed GET https://user:secret@proxy.example:8080/path?access_token=abc123&x=1')).toBe(
      'failed GET https://***@proxy.example:8080/path?...',
    )
    expect(sanitizeLogMessage('dial socks5h://alice:hunter2@198.51.100.7:10808 failed')).toBe(
      'dial socks5h://***@198.51.100.7:10808 failed',
    )
    expect(sanitizeLogMessage('cookie=remixsid=1234567890; password=mysecret')).not.toContain('1234567890')
    expect(sanitizeLogMessage('cookie=remixsid=1234567890; password=mysecret')).not.toContain('mysecret')
    const jsonErr = sanitizeLogMessage('{"access_token":"vk1.a.SECRET","clientSecret":"topsecret","password":"pw"}')
    expect(jsonErr).not.toContain('SECRET')
    expect(jsonErr).not.toContain('topsecret')
    expect(jsonErr).not.toContain('"pw"')
    expect(sanitizeLogMessage('https://user:p@ssword@proxy.example:1080/a#access_token=xyz')).toBe(
      'https://***@proxy.example:1080/a#...',
    )
    expect(sanitizeLogMessage('open nocturne://together?code=ABCD-EFGH-JKLM-NPQR')).toBe(
      'open nocturne://together?...',
    )
  })

  it('flattens newlines and bounds long messages', () => {
    const out = sanitizeLogMessage(`line1\nline2\r\t${'a'.repeat(600)}`)
    expect(out).not.toContain('\n')
    expect(out.length).toBeLessThanOrEqual(481)
  })
})

describe('formatDiagnosticsContext', () => {
  it('formats a compact privacy-safe multi-line state summary without personal data', () => {
    const text = formatDiagnosticsContext({
      online: true,
      activeService: 'youtube',
      connected: { vk: true, sc: false, spotify: true, youtube: true },
      bridge: { available: true, version: '1.2.1' },
      playback: {
        service: 'youtube',
        isLocal: false,
        isPlaying: true,
        isLoading: false,
        playbackRate: 1,
        hasError: false,
      },
      settings: {
        lowPower: false,
        crossfade: 3,
        normalizeVolume: false,
        eqEnabled: true,
        islandEnabled: true,
        discordRpc: true,
        obsOverlayEnabled: true,
      },
      together: { phase: 'idle', role: null },
      viewport: '1440x900',
    })

    expect(text).toContain('services: active=youtube connected=[vk,spotify,youtube]')
    expect(text).toContain('bridge: ok v1.2.1')
    expect(text).toContain('playback: service=youtube playing=true loading=false rate=1')
    expect(text).toContain('flags: lowPower=false eq=true crossfade=3s norm=false island=true discord=true obs=true')
    expect(text).toContain('env: online=true viewport=1440x900 together=idle')
  })

  it('collectDiagnosticsContext returns formatted output and survives throwing providers', () => {
    registerDiagnosticsProvider(null)
    expect(collectDiagnosticsContext()).toBeNull()

    registerDiagnosticsProvider(() => {
      throw new Error('store unavailable')
    })
    expect(collectDiagnosticsContext()).toBeNull()

    registerDiagnosticsProvider(() => ({
      online: false,
      activeService: 'vk',
      connected: { vk: false, sc: false, spotify: false, youtube: false },
      bridge: { available: false, version: null },
      playback: { service: null, isLocal: false, isPlaying: false, isLoading: false, playbackRate: 1, hasError: true },
      settings: {
        lowPower: true,
        crossfade: 0,
        normalizeVolume: true,
        eqEnabled: false,
        islandEnabled: false,
        discordRpc: false,
        obsOverlayEnabled: false,
      },
      together: { phase: 'live', role: 'host' },
      viewport: '1280x720',
    }))
    const collected = collectDiagnosticsContext()
    expect(collected).toContain('bridge: off')
    expect(collected).toContain('playback: service=none playing=false loading=false rate=1 err=true')
    expect(collected).toContain('together=live(host)')
    registerDiagnosticsProvider(null)
  })
})
