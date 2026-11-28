import { randomBytes, randomInt } from 'node:crypto'
import type { Config } from './config.ts'
import type { RefusalSource } from './contract.ts'
import type { DecisionStore, PairedDevice } from './store.ts'
import type { TelegramPort, TgMessage } from './telegram.ts'

/** §8: a `/pair` code lives for ten minutes. */
export const PAIR_CODE_TTL_MS = 10 * 60_000

const SIX_DIGITS = /^\d{6}$/
const PAIR_COMMAND = /^\/pair(?:@(\w+))?(?:\s[\s\S]*)?$/i

export function pairCodeText(code: string): string {
  return `Pairing code: ${code}. Valid for 10 minutes. Enter it once in the pairing page. Test data.`
}

export const pairRefusalText = {
  notApprover: 'Refused: only the approver can pair a device.',
  locked: 'Refused: pairing is locked. A device is already paired.',
} as const

export type PairResult =
  | { status: 200; deviceToken: string }
  | { status: 401 | 403; code: 'BAD_PAIR_CODE' | 'PAIR_LOCKED' }

export type PairCommandOutcome =
  | { kind: 'ignored'; why: string }
  | { kind: 'code'; code: string; expiresAt: string; messageId: number }
  | { kind: 'refused'; code: 'NOT_APPROVER' | 'PAIR_LOCKED' }

export type Pairing = {
  /** Gives the configured approver a fresh six-digit code with its ten-minute expiry. */
  issueCode(input: { now: Date; approverName?: string }): { code: string; expiresAt: string }
  /** Spends a code once and stores the device token; the first success locks every later attempt. */
  pair(input: { code: string; now?: Date; actor?: string }): PairResult
  device(token: string | null | undefined): PairedDevice | null
  isPaired(token: string | null | undefined): boolean
  pairedDevice(): PairedDevice | null
  recordRefusal(input: { code: 'NOT_APPROVER' | 'PAIR_LOCKED'; actor: string; now: Date; source?: RefusalSource }): void
}

export function defaultPairCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0')
}

export function defaultDeviceToken(): string {
  return randomBytes(32).toString('hex')
}

/** True for any text that addresses `/pair`, so the intake can hand it to the pairing service. */
export function looksLikePairCommand(text: string): boolean {
  return /^\/pair(?:@\w+)?(?:\s|$)/i.test(text.trim())
}

/**
 * The pairing service. It owns the six-digit code and the device token, and leaves every write to
 * the decision store so the pairing tables and the refusal log share the one writer (§12 W1).
 */
export function createPairing({
  store,
  approver,
  now = () => new Date(),
  generateCode = defaultPairCode,
  generateToken = defaultDeviceToken,
  ttlMs = PAIR_CODE_TTL_MS,
}: {
  store: DecisionStore
  approver: string
  now?: () => Date
  generateCode?: () => string
  generateToken?: () => string
  ttlMs?: number
}): Pairing {
  return {
    issueCode({ now: issuedAt, approverName }) {
      const expiresAt = new Date(issuedAt.getTime() + ttlMs).toISOString()
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const code = generateCode()
        if (!SIX_DIGITS.test(code)) throw new Error('a pair code must be six digits')
        try {
          store.createPairCode({ code, approver, ...(approverName === undefined ? {} : { approverName }), expiresAt })
          return { code, expiresAt }
        } catch (error) {
          if (attempt === 4) throw error
        }
      }
      throw new Error('could not issue a pair code')
    },

    pair({ code, now: at = now(), actor = 'unknown' }) {
      const result = store.pairDevice({ code, deviceToken: generateToken(), actor, now: at })
      return result.paired
        ? { status: 200, deviceToken: result.device.deviceToken }
        : { status: result.code === 'PAIR_LOCKED' ? 403 : 401, code: result.code }
    },

    device(token) {
      return token === null || token === undefined ? null : store.deviceByToken(token)
    },

    isPaired(token) {
      return token !== null && token !== undefined && store.deviceByToken(token) !== null
    },

    pairedDevice() {
      return store.pairedDevice()
    },

    recordRefusal({ code, actor, now: at, source = 'telegram' }) {
      store.recordPairRefusal({ at, code, actor, source })
    },
  }
}

/**
 * `/pair` in a private chat with the bot (§8). The code goes only to the allowlisted approver;
 * a group chat, another bot address or a bot account is ignored so no code leaks to the group.
 */
export async function handlePairCommand({
  message,
  config,
  telegram,
  pairing,
  now,
}: {
  message: TgMessage
  config: Config
  telegram: TelegramPort
  pairing: Pairing
  now: Date
}): Promise<PairCommandOutcome> {
  const text = message.text?.trim() ?? ''
  const command = PAIR_COMMAND.exec(text)
  if (command === null) return { kind: 'ignored', why: 'not a pair command' }
  const addressedTo = command[1]
  if (addressedTo !== undefined && addressedTo.toLowerCase() !== config.botUsername.toLowerCase()) {
    return { kind: 'ignored', why: 'other bot' }
  }
  if (message.chat.type !== 'private') return { kind: 'ignored', why: 'not a private chat' }
  const from = message.from
  if (from === undefined || from.is_bot) return { kind: 'ignored', why: 'not a user' }

  const chatId = message.chat.id
  if (!config.approverUserIds.includes(from.id)) {
    pairing.recordRefusal({ code: 'NOT_APPROVER', actor: String(from.id), now, source: 'telegram' })
    await telegram.sendMessage({ chatId, text: pairRefusalText.notApprover, replyToMessageId: message.message_id })
    return { kind: 'refused', code: 'NOT_APPROVER' }
  }

  if (pairing.pairedDevice() !== null) {
    pairing.recordRefusal({ code: 'PAIR_LOCKED', actor: String(from.id), now, source: 'telegram' })
    await telegram.sendMessage({ chatId, text: pairRefusalText.locked, replyToMessageId: message.message_id })
    return { kind: 'refused', code: 'PAIR_LOCKED' }
  }

  // §10: the lens names the approver as Telegram does; the name comes from their own /pair message.
  const approverName = [from.first_name, from.last_name].filter(Boolean).join(' ')
  const issued = pairing.issueCode({ now, ...(approverName === '' ? {} : { approverName }) })
  const { messageId } = await telegram.sendMessage({
    chatId,
    text: pairCodeText(issued.code),
    replyToMessageId: message.message_id,
  })
  return { kind: 'code', code: issued.code, expiresAt: issued.expiresAt, messageId }
}
