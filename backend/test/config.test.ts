import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../src/config.ts'
import { startHttp } from '../src/http.ts'
import { DecisionStore } from '../src/store.ts'
import { whisperInferenceUrl, whisperServerCommand } from '../src/whisper.ts'

const BASE = {
  TELEGRAM_BOT_TOKEN: 'test-token',
  TELEGRAM_BOT_USERNAME: 'aoh_test_team_bot',
  TELEGRAM_GROUP_CHAT_ID: '-100',
  TELEGRAM_APPROVER_USER_ID: '11',
  TELEGRAM_TEST_TEAMMATE_USER_ID: '22',
}

const withCap = (value: string) => loadConfig({ ...BASE, AOH_CAP_USDC: value })

test('config demo cap lowers the USDC cap', () => {
  assert.equal(loadConfig(BASE).capMinor.USDC, 10_000_000_000, 'the default is unchanged')
  const lowered = withCap('50')
  assert.equal(lowered.capMinor.USDC, 50_000_000)
  assert.equal(lowered.capMinor.USD, 100, 'the USD cap does not change')
  assert.equal(withCap('10000').capMinor.USDC, 10_000_000_000, 'exactly the frozen cap is accepted')
  assert.equal(withCap('0.000001').capMinor.USDC, 1)
  assert.equal(withCap('50.5').capMinor.USDC, 50_500_000)
})

test('config demo cap above the frozen cap refuses to start', () => {
  for (const value of ['10000.000001', '10001', '99999999999999999999']) {
    assert.throws(() => withCap(value), /setting AOH_CAP_USDC/, value)
  }
})

test('config demo cap zero negative or malformed refuses to start', () => {
  const bad = ['0', '0.0', '0.000000', '-5', '+5', 'abc', '', '1e3', '1E3', '0x10', '0x0', '5.', '.5', '1.0000001', 'NaN', 'Infinity', '5 0']
  for (const value of bad) {
    assert.throws(() => withCap(value), /^Error: setting AOH_CAP_USDC/, JSON.stringify(value))
  }
})

test('config demo cap uses the request amount parser', () => {
  // The same minor-unit result as a request amount of the same text, with integer math only.
  assert.equal(withCap('7800').capMinor.USDC, 7_800_000_000)
  assert.equal(withCap('12.345678').capMinor.USDC, 12_345_678)
  assert.equal(withCap('0.1').capMinor.USDC, 100_000, 'no float drift')
  // Same text rules as a request amount: surrounding spaces and thousands commas are accepted.
  assert.equal(withCap(' 50 ').capMinor.USDC, 50_000_000)
  assert.equal(withCap('1,000').capMinor.USDC, 1_000_000_000)
  assert.equal(withCap('9999.999999').capMinor.USDC, 9_999_999_999)
})

test('AOH_HOST defaults to loopback', async () => {
  assert.equal(loadConfig(BASE).host, '127.0.0.1')
  assert.equal(loadConfig({ ...BASE, AOH_HOST: '' }).host, '127.0.0.1', 'an empty setting keeps the default')
  assert.equal(loadConfig({ ...BASE, AOH_HOST: '0.0.0.0' }).host, '0.0.0.0', 'the container listens on every interface')
  assert.equal(loadConfig({ ...BASE, AOH_HOST: '127.0.0.1' }).host, '127.0.0.1')

  // The server itself binds loopback when no host is passed, so the Mac setup is unchanged.
  const dir = mkdtempSync(join(tmpdir(), 'aoh-host-'))
  const store = new DecisionStore(':memory:', { refusalsPath: join(dir, 'refusals.log') })
  const server = startHttp({ store, port: 0 })
  const open = startHttp({ store, port: 0, host: '0.0.0.0' })
  try {
    await once(server, 'listening')
    assert.equal((server.address() as AddressInfo).address, '127.0.0.1')
    if (!open.listening) await once(open, 'listening')
    assert.equal((open.address() as AddressInfo).address, '0.0.0.0', 'the configured host is the one bound')
  } finally {
    server.close()
    open.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('AOH_HOST refuses other values', () => {
  for (const value of ['localhost', '::', '::1', '10.0.0.5', '169.58.102.224', '127.0.0.1x', '0', 'glancegate']) {
    assert.throws(() => loadConfig({ ...BASE, AOH_HOST: value }), /^Error: setting AOH_HOST must be 127\.0\.0\.1 or 0\.0\.0\.0$/, JSON.stringify(value))
  }
})

test('whisper settings come from the environment', () => {
  // No settings: the Mac defaults stay (Homebrew binary, port 8080) and Parakeet stays the engine.
  const mac = loadConfig(BASE)
  assert.deepEqual(mac.whisper, {})
  assert.equal(mac.speechEngine, 'parakeet')
  assert.equal(whisperInferenceUrl(mac.whisper), 'http://127.0.0.1:8080/inference')
  assert.equal(whisperServerCommand(mac.whisper).binary, '/opt/homebrew/bin/whisper-server')

  const linux = loadConfig({
    ...BASE,
    AOH_SPEECH_ENGINE: 'whisper',
    AOH_WHISPER_BINARY: ' /usr/local/bin/whisper-server ',
    AOH_WHISPER_MODEL: '/models/ggml-base.en.bin',
    AOH_WHISPER_PORT: '8178',
  })
  assert.equal(linux.speechEngine, 'whisper')
  assert.deepEqual(linux.whisper, { binary: '/usr/local/bin/whisper-server', model: '/models/ggml-base.en.bin', port: 8178 })
  assert.equal(whisperInferenceUrl(linux.whisper), 'http://127.0.0.1:8178/inference', 'whisper-server stays on loopback')
  assert.deepEqual(whisperServerCommand(linux.whisper), {
    binary: '/usr/local/bin/whisper-server',
    args: ['-m', '/models/ggml-base.en.bin', '--host', '127.0.0.1', '--port', '8178', '-l', 'en', '-nt'],
  })

  for (const port of ['abc', '-1', '0', '65536', '80.5']) {
    assert.throws(() => loadConfig({ ...BASE, AOH_WHISPER_PORT: port }), /^Error: setting AOH_WHISPER_PORT/, port)
  }
})
