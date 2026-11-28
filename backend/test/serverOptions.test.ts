import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../src/config.ts'
import { serverOptions } from '../src/serverOptions.ts'
import { DecisionStore } from '../src/store.ts'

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
