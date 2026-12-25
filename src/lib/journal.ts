import { invoke, isTauri, setInvokeErrorReporter } from './tauri'

const MAX_LOG_MESSAGE_CHARS = 480

export interface DiagnosticsSnapshot {
  online: boolean
  activeService: string
  connected: {
    vk: boolean
    sc: boolean
    spotify: boolean
    youtube: boolean
  }
  bridge: {
    available: boolean
    version: string | null
  }
  playback: {
    service: string | null
    isLocal: boolean
    isPlaying: boolean
    isLoading: boolean
    playbackRate: number
    hasError: boolean
  }
  settings: {
    lowPower: boolean
    crossfade: number
    normalizeVolume: boolean
    eqEnabled: boolean
    islandEnabled: boolean
    discordRpc: boolean
    obsOverlayEnabled: boolean
  }
  together: {
    phase: string
    role: string | null
  }
  viewport: string
}

/**
 * Strips credentials, bearer/OAuth tokens, query strings, key=value secrets, and control characters
 * from any string before it reaches the troubleshooting log.
 */
export function sanitizeLogMessage(raw: string): string {
  if (!raw) return ''
  let out = raw
    // Strip userinfo (including passwords containing `@`), query strings, and `#fragment` from URLs.
    .replace(
      /\b(https?|socks5h?|wss?|nocturne):\/\/([^\s/"'<>]+@)?([^\s/?#"'<>]+)(\/[^\s?#"<>']*)?(\?[^\s#"<>']*)?(#[^\s"'<>]*)?/gi,
      (
        _match,
        scheme: string,
        userInfo: string | undefined,
        host: string,
        path: string | undefined,
        query: string | undefined,
        fragment: string | undefined,
      ) => {
        const redactedUser = userInfo ? '***@' : ''
        const cleanPath = path ?? ''
        const redactedQuery = query ? '?...' : ''
        const redactedFragment = fragment ? '#...' : ''
        return `${scheme}://${redactedUser}${host}${cleanPath}${redactedQuery}${redactedFragment}`
      },
    )
    // Redact Bearer / OAuth / Basic authorization tokens.
    .replace(/\b(Bearer|OAuth|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 ***')
    // Redact common secret key=value, key:value, and JSON-quoted pairs (snake_case & camelCase).
    .replace(
      /\b(access_token|accessToken|refresh_token|refreshToken|id_token|idToken|client_token|clientToken|client_secret|clientSecret|license_auth_token|licenseAuthToken|oauth_token|oauthToken|password|passwd|secret|cookie|set-cookie|authorization|api_key|apiKey|apikey|x-nocturne-token|remixsid|remixnsid|sp_dc)(["']?\s*[:=]\s*)(?:(["'])([^"']*)\3|([^\s;,'"&}\]]+))/gi,
      (match, key: string, sep: string, quote: string | undefined, quotedVal: string | undefined, rawVal: string | undefined) => {
        const val = quotedVal ?? rawVal ?? ''
        if (/^(?:Bearer|OAuth|Basic)\s+\*\*\*$/i.test(val)) return match
        return quote ? `${key}${sep}${quote}***${quote}` : `${key}${sep}***`
      },
    )
    // Flatten control characters to single spaces so hostile text cannot forge log lines.
    .replace(/[\x00-\x1f\x7f]/g, ' ')

  if (out.length > MAX_LOG_MESSAGE_CHARS) {
    out = `${out.slice(0, MAX_LOG_MESSAGE_CHARS)}…`
  }
  return out
}

/** Formats a privacy-safe multi-line client diagnostics summary (never includes tokens, IPs, names, or track titles). */
export function formatDiagnosticsContext(snap: DiagnosticsSnapshot): string {
  const connected = (['vk', 'sc', 'spotify', 'youtube'] as const).filter((k) => snap.connected[k])
  const connectedLabel = connected.length > 0 ? `[${connected.join(',')}]` : '[]'
  const bridgeLabel = snap.bridge.available
    ? `ok${snap.bridge.version ? ` v${sanitizeLogMessage(snap.bridge.version)}` : ''}`
    : 'off'
  const playbackParts = [
    `service=${snap.playback.service ?? 'none'}`,
    `playing=${snap.playback.isPlaying}`,
    `loading=${snap.playback.isLoading}`,
    `rate=${snap.playback.playbackRate}`,
  ]
  if (snap.playback.isLocal) playbackParts.push('local=true')
  if (snap.playback.hasError) playbackParts.push('err=true')

  const togetherLabel = snap.together.role ? `${snap.together.phase}(${snap.together.role})` : snap.together.phase

  return [
    `services: active=${snap.activeService} connected=${connectedLabel}`,
    `bridge: ${bridgeLabel}`,
    `playback: ${playbackParts.join(' ')}`,
    `flags: lowPower=${snap.settings.lowPower} eq=${snap.settings.eqEnabled} crossfade=${snap.settings.crossfade}s norm=${snap.settings.normalizeVolume} island=${snap.settings.islandEnabled} discord=${snap.settings.discordRpc} obs=${snap.settings.obsOverlayEnabled}`,
    `env: online=${snap.online} viewport=${snap.viewport} together=${togetherLabel}`,
  ].join('\n')
}

let diagnosticsProvider: (() => DiagnosticsSnapshot | null) | null = null

export function registerDiagnosticsProvider(provider: (() => DiagnosticsSnapshot | null) | null): void {
  diagnosticsProvider = provider
}

export function collectDiagnosticsContext(): string | null {
  if (!diagnosticsProvider) return null
  try {
    const snap = diagnosticsProvider()
    return snap ? formatDiagnosticsContext(snap) : null
  } catch {
    return null
  }
}

/**
 * Adds a line to the troubleshooting journal (Rust keeps it, rotated, ~10 MB max).
 * Never pass tokens, URLs with queries, track titles or anything else personal.
 */
export function journal(area: string, message: string) {
  if (isTauri()) void invoke('journal_write', { area, message: sanitizeLogMessage(message) }).catch(() => {})
}

/** The newest part of the journal, prepended with a privacy-safe diagnostics snapshot. */
export async function journalTail(): Promise<string> {
  return isTauri() ? invoke<string>('journal_tail', { context: collectDiagnosticsContext() }) : ''
}

export async function openJournalFolder(): Promise<void> {
  if (isTauri()) await invoke('journal_open_dir')
}

/** Copies the journal to the clipboard; returns false when there is nothing to copy. */
export async function copyJournal(): Promise<boolean> {
  const text = await journalTail()
  if (!text.trim()) return false
  await navigator.clipboard.writeText(text)
  return true
}

function describeErrorUnknown(err: unknown): string {
  if (err instanceof Error) {
    const topFrame = err.stack
      ?.split('\n')
      .slice(1)
      .map((line) => line.trim())
      .find(Boolean)
    return topFrame ? `${err.name}: ${err.message} (${topFrame})` : `${err.name}: ${err.message}`
  }
  if (typeof err === 'string') return err
  if (err && typeof err === 'object') {
    const obj = err as Record<string, unknown>
    const kind = typeof obj.kind === 'string' ? obj.kind : null
    const code = typeof obj.code === 'number' || typeof obj.code === 'string' ? obj.code : null
    const msg = typeof obj.message === 'string' ? obj.message : null
    if (kind || msg || code !== null) {
      return [kind, code !== null ? `code=${code}` : null, msg].filter(Boolean).join(' ')
    }
    try {
      return JSON.stringify(err)
    } catch {
      return String(err)
    }
  }
  return String(err)
}

function isBenignIpcError(errText: string): boolean {
  const lower = errText.toLowerCase()
  return (
    lower.includes('отменена') ||
    lower.includes('cancelled') ||
    lower.includes('canceled') ||
    lower.includes('aborted') ||
    lower.includes('superseded')
  )
}

let hooksInstalled = false

/** Uncaught errors, rejected promises, console errors, and failed Tauri IPC calls are logged automatically. */
export function journalUncaughtErrors() {
  if (hooksInstalled) return
  hooksInstalled = true

  setInvokeErrorReporter((cmd, elapsedMs, err) => {
    const text = describeErrorUnknown(err)
    if (isBenignIpcError(text)) return
    journal('ipc', `${cmd} failed (${elapsedMs}ms): ${text}`)
  })

  window.addEventListener('error', (e) => {
    const file = e.filename?.split('/').pop() ?? '?'
    const detail = e.error instanceof Error ? describeErrorUnknown(e.error) : e.message
    journal('ui', `uncaught: ${detail} at ${file}:${e.lineno}:${e.colno}`)
  })

  window.addEventListener('unhandledrejection', (e) => {
    journal('ui', `unhandled rejection: ${describeErrorUnknown(e.reason)}`)
  })

  // Capture unexpected console.error calls (throttled and guarded against recursion).
  const origConsoleError = console.error.bind(console)
  let inConsoleHook = false
  let lastConsoleMsg = ''
  let lastConsoleAt = 0
  console.error = (...args: unknown[]) => {
    origConsoleError(...args)
    if (inConsoleHook || !isTauri()) return
    inConsoleHook = true
    try {
      const rendered = args
        .map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : typeof a === 'string' ? a : String(a)))
        .join(' ')
      // ErrorBoundary logs directly with structured componentStack; avoid duplicate lines.
      if (!rendered || rendered.startsWith('[ErrorBoundary:')) return
      const clean = sanitizeLogMessage(rendered)
      const now = Date.now()
      if (clean === lastConsoleMsg && now - lastConsoleAt < 3000) return
      lastConsoleMsg = clean
      lastConsoleAt = now
      journal('ui', `console.error: ${clean}`)
    } finally {
      inConsoleHook = false
    }
  }
}
