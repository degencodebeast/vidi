import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCardService } from '../src/card.ts'
import { loadConfig } from '../src/config.ts'
import { serverOptions } from '../src/serverOptions.ts'
import { DecisionStore } from '../src/store.ts'
import { createTransferChecks } from '../src/transferNote.ts'

const BASE = {
  TELEGRAM_BOT_TOKEN: 'test-token',
  TELEGRAM_BOT_USERNAME: 'aoh_test_team_bot',
  TELEGRAM_GROUP_CHAT_ID: '-100',
  TELEGRAM_APPROVER_USER_ID: '11',
  TELEGRAM_TEST_TEAMMATE_USER_ID: '22',
}

test('the backend passes the host and the whisper settings to the server', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-options-'))
  const store = new DecisionStore(':memory:', { refusalsPath: join(dir, 'refusals.log') })
  try {
    const hosted = loadConfig({
      ...BASE,
      AOH_HOST: '0.0.0.0',
      AOH_PORT: '8787',
      AOH_SPEECH_ENGINE: 'whisper',
      AOH_WHISPER_BINARY: '/usr/local/bin/whisper-server',
      AOH_WHISPER_MODEL: '/models/ggml-base.en.bin',
      AOH_WHISPER_PORT: '8178',
    })
    const options = serverOptions({ config: hosted, store, chatId: () => -100 })
    assert.equal(options.host, '0.0.0.0')
    assert.equal(options.port, 8787)
    assert.deepEqual(options.speech, {
      engine: 'whisper',
      whisper: { config: { binary: '/usr/local/bin/whisper-server', model: '/models/ggml-base.en.bin', port: 8178 } },
    })

    // The Mac: no settings give loopback, Parakeet and the Whisper defaults.
    const mac = serverOptions({ config: loadConfig(BASE), store, chatId: () => -100 })
    assert.equal(mac.host, '127.0.0.1')
    assert.deepEqual(mac.speech, { engine: 'parakeet', whisper: { config: {} } })
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the backend passes the note checks and both secrets to the server', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aoh-options-'))
  const store = new DecisionStore(':memory:', { refusalsPath: join(dir, 'refusals.log') })
  try {
    const hookSecret = 'test-hook-secret-0123456789abcdef-never-in-a-log'
    const spenderSecret = 'test-spender-secret-0123456789abcdef-never-in-a-log'
    const config = loadConfig({ ...BASE, AOH_HOOK_SECRET: hookSecret, GG_SPENDER_SECRET: spenderSecret, AOH_CAP_USDC: '50' })
    const cards = createCardService({ store, approvers: [11], botUsername: 'aoh_test_team_bot', clock: () => new Date(0) })
    const transferChecks = createTransferChecks({ store, cards, check: async () => 'not_checked', now: () => new Date(0) })
    const chatId = () => -100
    const options = serverOptions({ config, store, cards, chatId, transferChecks })

    assert.equal(options.transferChecks, transferChecks, 'the note checks reach the server')
    assert.deepEqual(options.spender, { secret: spenderSecret }, 'the note route gets its own secret')
    assert.equal(options.cards, cards)
    const hook = options.hook
    assert.ok(hook !== undefined, 'the hook is on with its secret')
    assert.equal(hook.secret, hookSecret)
    assert.deepEqual(hook.requesters, ['pagelog', 'pagelog-stand-in', 'claude-agent'])
    assert.deepEqual(hook.capMinor, { USDC: 50_000_000, USD: 100 }, 'the hook uses the demo cap')
    assert.equal(hook.cards, cards, 'the hook posts its cards through the card service')
    assert.equal(hook.chatId, chatId)

    // With no secrets and no checks, the note route and the hook stay off.
    const off = serverOptions({ config: loadConfig(BASE), store, chatId })
    assert.equal(off.transferChecks, undefined)
    assert.equal(off.spender, undefined)
    assert.equal(off.hook, undefined)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
