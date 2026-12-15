// Exercises the built Windows host over the same framed stdio protocol as Chrome.
// It never sends cookies or changes connected accounts. Start the player separately
// for --expect online. Offline checks require the player to be closed.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: {
  exe: { type: 'string', default: 'src-tauri/target/release/Alcyrel-Queue-Lyrics.exe' },
  expect: { type: 'string', default: 'offline' },
} })
assert.ok(['offline', 'online'].includes(values.expect), '--expect must be offline or online')
const exe = resolve(values.exe)
const extension = JSON.parse(readFileSync(new URL('../extension/alcyrel-bridge/manifest.json', import.meta.url), 'utf8'))
assert.equal(extension.version, '1.2.0')
assert.ok(extension.permissions.includes('nativeMessaging'))
const origin = 'chrome-extension://jlpjgmlhbphfaicpehpkeonpemkkdjih/'
const maxFrameBytes = 512 * 1024
const timeoutMs = 8000

class NativeHost {
  events = new EventEmitter()
  messages = []
  buffer = Buffer.alloc(0)
  failure = null
  sequence = 0

  constructor(args) {
    this.child = spawn(exe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    this.exited = new Promise((resolveExit) => {
      this.child.once('exit', (code, signal) => resolveExit({ code, signal }))
      this.child.once('error', (error) => {
        this.failure = error
        this.events.emit('updated')
        resolveExit({ code: null, error: error.message })
      })
    })
    this.child.stdin.on('error', (error) => {
      this.failure = error
      this.events.emit('updated')
    })
    this.child.stdout.on('data', (data) => {
      try {
        this.buffer = Buffer.concat([this.buffer, data])
        while (this.buffer.length >= 4) {
          const length = this.buffer.readUInt32LE()
          assert.ok(length > 0 && length <= maxFrameBytes, 'invalid response frame length')
          if (this.buffer.length < length + 4) break
          this.messages.push(JSON.parse(this.buffer.subarray(4, length + 4).toString('utf8')))
          this.buffer = this.buffer.subarray(length + 4)
        }
      } catch (error) { this.failure = error }
      this.events.emit('updated')
    })
    this.child.stderr.resume()
  }

  async waitFor(predicate) {
    const signal = AbortSignal.timeout(timeoutMs)
    for (;;) {
      if (this.failure) throw this.failure
      const message = this.messages.find(predicate)
      if (message) return message
      await once(this.events, 'updated', { signal })
    }
  }

  async request(type, payload = {}) {
    const reqId = `verify-${++this.sequence}`
    const reply = this.waitFor((message) => message.reqId === reqId)
    const body = Buffer.from(JSON.stringify({ type, ...payload, reqId }), 'utf8')
    const header = Buffer.alloc(4)
    header.writeUInt32LE(body.length)
    this.child.stdin.write(Buffer.concat([header, body]))
    return reply
  }

  async close() {
    this.child.stdin.end()
    let timer
    try {
      const result = await Promise.race([
        this.exited,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('native host did not exit after stdin EOF')), timeoutMs)
        }),
      ])
      assert.equal(result.code, 0, 'native host exit code')
      assert.equal(this.buffer.length, 0, 'truncated response frame')
    } finally {
      clearTimeout(timer)
      if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill()
    }
  }
}

const results = []
for (const args of [[origin, '--parent-window=0'], ['--parent-window=0', origin]]) {
  const host = new NativeHost(args)
  try {
    const first = await host.waitFor(() => true)
    if (values.expect === 'offline') {
      assert.equal(first.type, 'app_offline')
      results.push({ argumentOrder: args[0].startsWith('--') ? 'parent-first' : 'origin-first', offline: true })
    } else {
      assert.equal(first.type, 'hello')
      assert.equal(first.version, extension.version)
      const state = await host.request('get_state')
      assert.equal(state.ok, true)
      assert.equal(state.version, extension.version)
      const ping = await host.request('ping')
      assert.equal(ping.type, 'state')
      assert.equal(ping.ok, true)
      const sync = await host.request('sync_status')
      assert.equal(sync.type, 'sync_status_reply')
      assert.equal(sync.syncActive, state.syncActive)
      const empty = await host.request('pair_submit', { platforms: {} })
      assert.equal(empty.type, 'pair_result')
      assert.equal(empty.ok, false)
      const staleCancel = await host.request('pair_cancel', { pairId: Number.MAX_SAFE_INTEGER })
      assert.equal(staleCancel.ok, true)
      const after = await host.request('get_state')
      assert.deepEqual(after.pairing, state.pairing, 'stale cancellation changed the active pairing')
      assert.deepEqual(after.alreadyConnected, state.alreadyConnected, 'connected accounts changed')
      results.push({ argumentOrder: args[0].startsWith('--') ? 'parent-first' : 'origin-first', version: first.version,
        handshake: true, getState: true, ping: true, syncStatus: true, invalidSubmitRejected: true, staleCancelIgnored: true })
    }
  } finally { await host.close() }
}
console.log(JSON.stringify({ exe, sha256: createHash('sha256').update(readFileSync(exe)).digest('hex'), expect: values.expect, results }, null, 2))
