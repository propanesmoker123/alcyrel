import { once } from 'node:events'
import { createServer } from 'node:http'
import { expect, test, vi } from 'vitest'
import { createRelayHandler } from './server.mjs'

test('local health aliases do not deliver messages or depend on provider logins', async () => {
  const external = vi.fn(() => { throw new Error('Network disabled in this fixture') })
  const handler = createRelayHandler({ fetchImpl: external, soundCloudExchange: external })
  const server = createServer((req, res) => {
    void handler(req, res).catch(() => { res.writeHead(500); res.end() })
  })
  server.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const base = 'http://127.0.0.1:' + server.address().port
    for (const path of ['/health', '/nocturne-feedback/health', '/feedback/health']) {
      const response = await fetch(base + path, { redirect: 'error', signal: AbortSignal.timeout(2000) })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ ok: true })
    }
    expect(external).not.toHaveBeenCalled()
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
})
