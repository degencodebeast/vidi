import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { connect, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REQUEST_TIMEOUT_MS, startHttp } from '../src/http.ts'
import { createPairing } from '../src/pairing.ts'
import { DecisionStore } from '../src/store.ts'

test('a request body slower than the limit gets 408', async () => {
  // The real limit is 30 seconds (a 96,000-byte voice clip at about 3.2 KB/s); the test sets 300 ms.
  assert.equal(REQUEST_TIMEOUT_MS, 30_000)
  const dir = mkdtempSync(join(tmpdir(), 'aoh-request-limit-'))
  const store = new DecisionStore(':memory:', { refusalsPath: join(dir, 'refusals.log') })
  // With pairing on, the pair route reads the body before it answers.
  const server = startHttp({ store, pairing: createPairing({ store, approver: '11' }), port: 0, requestTimeoutMs: 300 })
  try {
    await once(server, 'listening')
    const socket = connect((server.address() as AddressInfo).port, '127.0.0.1')
    let answer = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      answer += chunk
    })
    const closed = once(socket, 'close')
    // A pair request whose 100-byte body never ends: one byte every 100 ms.
    socket.write('POST /api/pair HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{')
    const drip = setInterval(() => socket.write(' '), 100)
    try {
      const started = Date.now()
      await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(new Error('the slow request stayed open for 3 s')), 3_000))])
      assert.match(answer, /^HTTP\/1\.1 408 /)
      assert.ok(Date.now() - started < 3_000)
    } finally {
      clearInterval(drip)
      socket.destroy()
    }
  } finally {
    server.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
