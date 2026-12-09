import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { test } from 'vitest'
import { createRelayHandler } from './server.mjs'
import { createSoundCloudExchange } from './soundcloud-oauth.mjs'

const credentials = { clientId: 'nocturne-fixture', clientSecret: 'fixture-server-secret' }
const request = { code: 'fixture-code', verifier: 'v'.repeat(64) }

function fixture() {
  const upstream = []
  const exchange = createSoundCloudExchange({ ...credentials, fetchImpl: async (url, options) => {
    upstream.push({ url, ...options })
    return Response.json({ access_token: `access-${upstream.length}`, refresh_token: `refresh-${upstream.length}`, expires_in: 3600 })
  } })
  return { exchange, upstream }
}

test('the exchange uses only the registered app, redirect and PKCE verifier', async () => {
  const { exchange, upstream } = fixture()
  for (const invalid of [{ ...request, redirectUri: 'https://example.invalid' }, { ...request, verifier: 'short' }, { receipt: 'forged' }]) {
    assert.equal((await exchange(invalid)).status, 400)
  }
  const reply = await exchange(request)
  assert.equal(reply.status, 200)
  assert.equal(upstream.length, 1)
  assert.equal(upstream[0].url, 'https://secure.soundcloud.com/oauth/token')
  assert.equal(upstream[0].redirect, 'error')
  assert.deepEqual(Object.fromEntries(upstream[0].body), {
    client_id: credentials.clientId, client_secret: credentials.clientSecret,
    grant_type: 'authorization_code', redirect_uri: 'http://127.0.0.1:8766/soundcloud/callback', code: request.code, code_verifier: request.verifier,
  })
  assert.equal(reply.body.accessToken, 'access-1')
  assert.equal(reply.body.expiresIn, 3600)
  assert.doesNotMatch(JSON.stringify(reply.body), /refresh-1|fixture-server-secret/)
})

test('concurrent refresh and a retry after a lost response spend the old receipt once', async () => {
  const { exchange, upstream } = fixture()
  const { body } = await exchange(request)
  const input = { receipt: body.receipt }
  const [first, concurrent] = await Promise.all([exchange(input), exchange(input)])
  assert.equal(first.status, 200)
  assert.deepEqual(first, concurrent)
  assert.deepEqual(first, await exchange(input))
  assert.equal(upstream.length, 2)
  assert.equal(upstream[1].body.get('grant_type'), 'refresh_token')
  assert.equal(upstream[1].body.get('refresh_token'), 'refresh-1')
  assert.notEqual(first.body.receipt, body.receipt)
})

test('invalid grant permits reauthentication, provider failure can be retried', async () => {
  const exchange = createSoundCloudExchange({ ...credentials, fetchImpl: async (_url, { body }) => {
    if (body.get('code') === 'expired') return Response.json({ error: 'invalid_grant', error_description: 'private' }, { status: 400 })
    return Response.json({ error: 'unavailable', error_description: 'private' }, { status: 503 })
  } })
  assert.deepEqual(await exchange({ ...request, code: 'expired' }), { status: 401, body: { error: 'expired' } })
  assert.deepEqual(await exchange(request), { status: 502, body: { error: 'upstream' } })
})

test('the HTTPS relay route hands only JSON POSTs to the token exchange', async () => {
  const { exchange, upstream } = fixture()
  const handler = createRelayHandler({ soundCloudExchange: exchange })
  const server = http.createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const url = `http://127.0.0.1:${server.address().port}/nocturne-feedback/soundcloud/token`
    assert.equal((await fetch(url)).status, 404)
    assert.equal((await fetch(url, { method: 'POST', body: JSON.stringify(request) })).status, 415)
    assert.equal(upstream.length, 0)
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal((await response.json()).accessToken, 'access-1')
    assert.equal(upstream.length, 1)
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('supports server-configured nocturne:// redirect URI and rejects unsafe server redirect URIs', async () => {
  assert.throws(() => createSoundCloudExchange({ ...credentials, redirectUri: 'https://evil.test/cb' }))
  assert.throws(() => createSoundCloudExchange({ ...credentials, redirectUri: 'nocturne://auth/vk/callback' }))

  const upstream = []
  const exchange = createSoundCloudExchange({
    ...credentials,
    redirectUri: 'nocturne://auth/sc/callback',
    fetchImpl: async (url, options) => {
      upstream.push({ url, ...options })
      return Response.json({ access_token: 'access-dl', refresh_token: 'refresh-dl', expires_in: 3600 })
    },
  })
  const reply = await exchange(request)
  assert.equal(reply.status, 200)
  assert.equal(upstream[0].body.get('redirect_uri'), 'nocturne://auth/sc/callback')
})
