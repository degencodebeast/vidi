import type { Currency } from './money.ts'

export type Config = {
  botToken: string
  botUsername: string
  groupChatId: number
  approverUserIds: readonly number[]
  requesterUserIds: readonly number[]
  capMinor: Record<Currency, number>
  port: number
  dbPath: string
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim()
  if (!value) throw new Error(`missing setting ${name}`)
  return value
}

function integer(text: string, name: string): number {
  if (!/^-?\d+$/.test(text)) throw new Error(`setting ${name} is not an integer`)
  return Number(text)
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  return {
    botToken: required(env, 'TELEGRAM_BOT_TOKEN'),
    botUsername: required(env, 'TELEGRAM_BOT_USERNAME'),
    groupChatId: integer(required(env, 'TELEGRAM_GROUP_CHAT_ID'), 'TELEGRAM_GROUP_CHAT_ID'),
    approverUserIds: [integer(required(env, 'TELEGRAM_APPROVER_USER_ID'), 'TELEGRAM_APPROVER_USER_ID')],
    requesterUserIds: [integer(required(env, 'TELEGRAM_TEST_TEAMMATE_USER_ID'), 'TELEGRAM_TEST_TEAMMATE_USER_ID')],
    // Frozen fields, section 1: 10,000 USDC and USD 1.00 per request.
    capMinor: { USDC: 10_000_000_000, USD: 100 } satisfies Record<Currency, number>,
    port: integer(env.AOH_PORT?.trim() || '8787', 'AOH_PORT'),
    dbPath: env.AOH_DB_PATH?.trim() || 'data/approve-or-hold.sqlite',
  }
}
