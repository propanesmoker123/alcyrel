import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto'

const DEFAULT_REDIRECT_URI = 'http://127.0.0.1:8766/soundcloud/callback'
const TOKEN_URL = 'https://secure.soundcloud.com/oauth/token'
const CACHE_MS = 120_000
const MAX_EXCHANGES = 512
const token = (value, max) => typeof value === 'string' && value.length <= max && /^[!-~]+$/.test(value)
const error = (status, message) => ({ status, body: { error: message } })

function validRedirectUri(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 512) return null
  try {
    const url = new URL(trimmed)
    if (url.username || url.password || url.search || url.hash) return null
    if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port && Number(url.port) > 0 && url.pathname.startsWith('/') && !url.pathname.includes('..')) {
      return `http://127.0.0.1:${url.port}${url.pathname}`
    }
    if (url.protocol === 'nocturne:' && url.hostname === 'auth' && !url.port && (url.pathname === '/sc/callback' || url.pathname === '/soundcloud/callback')) {
      return `nocturne://auth${url.pathname}`
    }
  } catch {
    return null
  }
  return null
}

export function createSoundCloudExchange({ clientId, clientSecret, redirectUri = DEFAULT_REDIRECT_URI, fetchImpl = fetch }) {
  const configuredRedirectUri = validRedirectUri(redirectUri)
  if (!configuredRedirectUri) throw new Error('Invalid SoundCloud redirectUri')
  const key = hkdfSync('sha256', clientSecret, clientId, 'nocturne/soundcloud/refresh/v1', 32)
  const recent = new Map()

  function seal(refresh) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const encrypted = Buffer.concat([cipher.update(refresh, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url')
  }

  function unseal(receipt) {
    if (typeof receipt !== 'string' || !/^[A-Za-z0-9_-]{39,1200}$/.test(receipt)) return null
    const bytes = Buffer.from(receipt, 'base64url')
    if (bytes.toString('base64url') !== receipt) return null
    try {
      const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
      cipher.setAuthTag(bytes.subarray(12, 28))
      return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8')
    } catch {
      return null
    }
  }

  async function upstream(fields) {
    try {
      const res = await fetchImpl(TOKEN_URL, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12_000),
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...fields }),
      })
      const body = await res.json()
      if (!res.ok) {
        return res.status < 500 && body?.error === 'invalid_grant' ? error(401, 'expired') : error(502, 'upstream')
      }
      if (!token(body?.access_token, 8192) || !token(body?.refresh_token, 872) ||
          !Number.isSafeInteger(body.expires_in) || body.expires_in <= 0 || body.expires_in > 86_400) {
        return error(502, 'upstream')
      }
      return { status: 200, body: { accessToken: body.access_token, receipt: seal(body.refresh_token), expiresIn: body.expires_in } }
    } catch {
      return error(502, 'upstream')
    }
  }

  return async (input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return error(400, 'invalid')
    const fields = Object.keys(input)
    let grant
    if (fields.length === 2 && token(input.code, 2048) && typeof input.verifier === 'string' && /^[A-Za-z0-9._~-]{43,128}$/.test(input.verifier)) {
      grant = { grant_type: 'authorization_code', redirect_uri: configuredRedirectUri, code: input.code, code_verifier: input.verifier }
    } else if (fields.length === 1 && Object.hasOwn(input, 'receipt')) {
      const refresh = unseal(input.receipt)
      if (refresh) grant = { grant_type: 'refresh_token', refresh_token: refresh }
    }
    if (!grant) return error(400, 'invalid')

    const id = createHash('sha256').update(JSON.stringify(grant)).digest('hex')
    const now = Date.now()
    for (const [key, entry] of recent) if (entry.until <= now) recent.delete(key)
    if (recent.has(id)) return recent.get(id).result
    if (recent.size >= MAX_EXCHANGES) return error(503, 'busy')
    // Retrying a lost response must not spend the same refresh token a second time.
    const result = upstream(grant)
    recent.set(id, { result, until: now + CACHE_MS })
    const reply = await result
    if (reply.status !== 200) recent.delete(id)
    return reply
  }
}
