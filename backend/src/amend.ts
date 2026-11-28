import type { RefusalCode } from './contract.ts'
import { auditLine, type CardService, type Enqueue } from './card.ts'
import type { Config } from './config.ts'
import { formatAmount, parseAmount } from './money.ts'
import { plainOneLine } from './plainText.ts'
import { parseRequestCommand } from './requestCommand.ts'
import type { DecisionStore } from './store.ts'
import type { TgMessage } from './telegram.ts'
import { termsHash, type Terms } from './terms.ts'
import { refusalText } from './copy.ts'

/** §7 S7-04: `/amend <id> <amount>`, `/amend <id> payee=<payee>`, `/amend <id> reason=<reason>`. */
export const AMEND_FORM = '/amend <id> <amount> | /amend <id> payee=<payee> | /amend <id> reason=<reason>'

export type AmendChange = { field: 'amount' | 'payee' | 'reason'; text: string }

export type AmendCommand =
  | { kind: 'not_amend' }
  | { kind: 'bad_format' }
  /** `requestId` is null for an id of 16 or more digits: no such request, and no number conversion. */
  | { kind: 'amend'; requestId: number | null; idText: string; change: AmendChange }

const COMMAND = /^\/amend(?:@(\w+))?(?:\s+([\s\S]*))?$/
const BODY = /^(\d+)\s+([\s\S]+)$/
const NAMED = /^(payee|reason)\s*=\s*([\s\S]*)$/i

export function parseAmendCommand({ text, botUsername }: { text: string; botUsername: string }): AmendCommand {
  const command = COMMAND.exec(text.trim())
  if (!command) return { kind: 'not_amend' }
  const addressedTo = command[1]
  if (addressedTo !== undefined && addressedTo.toLowerCase() !== botUsername.toLowerCase()) {
    return { kind: 'not_amend' }
  }
  const body = BODY.exec((command[2] ?? '').trim())
  if (!body) return { kind: 'bad_format' }
  const idText = body[1] ?? ''
  const requestId = idText.length >= 16 ? null : Number(idText)
  const rest = (body[2] ?? '').trim()
  const named = NAMED.exec(rest)
  if (named) {
    const field = named[1]?.toLowerCase() === 'payee' ? 'payee' : 'reason'
    // §7: one line of plain text, at most 40 or 80 characters after the space collapse.
    const value = plainOneLine(named[2] ?? '', field)
    // One field per amend. A reason is the whole text after `reason=`, as for /hold, so words
    // inside it never count; a payee refuses a second ` payee=` or ` reason=` field.
    if (value === null || (field === 'payee' && /\s(?:payee|reason)\s*=/i.test(value))) return { kind: 'bad_format' }
    return { kind: 'amend', requestId, idText, change: { field, text: value } }
  }
  if (rest.includes('=') || /\s/.test(rest)) return { kind: 'bad_format' }
  return { kind: 'amend', requestId, idText, change: { field: 'amount', text: rest } }
}

export type AmendOutcome =
  | { kind: 'amend'; source: 'command' | 'edit'; result: 'applied' | 'refused' | 'unknown' | 'unchanged' | 'bad_format' }
  | { kind: 'ignored'; why: string }

export const amendText = {
  badFormat: `Refused: bad format. Use: ${AMEND_FORM}`,
  notOriginalRequester: (id: number): string => `Refused: only the original requester can amend #${id}.`,
  unchanged: (id: number): string => `No change to #${id}.`,
} as const

export type AmendService = {
  handleCommand(message: TgMessage, enqueue: Enqueue): AmendOutcome
  handleEdit(message: TgMessage, enqueue: Enqueue): AmendOutcome
}

/**
 * Amend from Telegram, by command or by an edit of the `/request` message (§4 S4-27). Each handler
 * is synchronous and only queues: the caller runs it inside the one `runUpdate` transaction of the
 * update, so the claim, the new version, the card edit and every reply commit together.
 */
export function createAmendService({
  config,
  store,
  cards,
}: {
  config: Config
  store: DecisionStore
  cards: Pick<CardService, 'refresh' | 'reply'>
}): AmendService {
  function replyToMessage(message: TgMessage, text: string, enqueue: Enqueue): void {
    enqueue({ kind: 'telegram_send', chatId: message.chat.id, text, replyToMessageId: message.message_id })
  }

  /** The cause of a refusal that the amend table can give, as a thread reply. */
  function refusalReply(code: RefusalCode, requestId: number, terms: Terms): string {
    switch (code) {
      case 'NOT_ORIGINAL_REQUESTER':
        return amendText.notOriginalRequester(requestId)
      case 'ALREADY_CONSUMED':
        return 'Refused: that request was already spent.'
      case 'ALREADY_DECIDED':
        return 'Refused: that request was already decided.'
      case 'OVER_CAP':
        return refusalText.overCap({
          amount: formatAmount({ minor: terms.amountMinor, currency: terms.currency }),
          cap: formatAmount({ minor: config.capMinor[terms.currency], currency: terms.currency }),
        })
      default:
        return `Refused: ${code}.`
    }
  }

  function applyTerms(
    { message, requestId, next, source }: { message: TgMessage; requestId: number; next: Terms; source: 'command' | 'edit' },
    enqueue: Enqueue,
  ): AmendOutcome {
    const from = message.from
    const request = store.get(requestId)
    if (from === undefined || request === null) {
      replyToMessage(message, `No request #${requestId}.`, enqueue)
      return { kind: 'amend', source, result: 'unknown' }
    }
    const isRequester = String(from.id) === request.requester
    const open = request.state !== 'consumed' && request.state !== 'refused'
    // Same terms change nothing, so nothing is written: a new version would void an approval for
    // terms that did not change. A refusal still takes precedence for a stranger or a final request.
    // Only an amend reopens a held request (§4 S4-21), so held is never a no-op.
    if (isRequester && open && request.state !== 'held' && termsHash(next) === request.termsHash) {
      if (source === 'command') replyToMessage(message, amendText.unchanged(requestId), enqueue)
      return { kind: 'amend', source, result: 'unchanged' }
    }
    const liveGrants = new Set(store.grants(requestId).filter((row) => row.voided_at === null).map((row) => row.grant_id))
    const result = store.amend({
      requestId,
      terms: next,
      overCap: next.amountMinor > config.capMinor[next.currency],
      originalRequester: isRequester,
      actor: String(from.id),
      source: 'telegram',
      now: new Date((message.edit_date ?? message.date) * 1000),
    })
    if (result.code === null || (result.code === 'OVER_CAP' && result.applied)) {
      // §11, design pack: one "VOIDED by amend" line for each approval this amend voided, with the
      // new terms id, before the card edit and any refusal.
      const newTermsHash = store.get(requestId)?.termsHash ?? termsHash(next)
      for (const grant of store.grants(requestId)) {
        if (!liveGrants.has(grant.grant_id) || grant.voided_at === null) continue
        cards.reply({ requestId, text: auditLine({ state: 'VOIDED', name: 'amend', at: grant.voided_at, termsHash: newTermsHash }) }, enqueue)
      }
      // The new terms (or the refusal of them) are on the card and in the thread.
      cards.refresh(requestId, enqueue)
      if (result.code !== null) {
        cards.reply({ requestId, text: refusalReply(result.code, requestId, next) }, enqueue)
        return { kind: 'amend', source, result: 'refused' }
      }
      return { kind: 'amend', source, result: 'applied' }
    }
    cards.reply({ requestId, text: refusalReply(result.code, requestId, next) }, enqueue)
    return { kind: 'amend', source, result: 'refused' }
  }

  function handleCommand(message: TgMessage, enqueue: Enqueue): AmendOutcome {
    const from = message.from
    if (message.text === undefined || from === undefined) return { kind: 'ignored', why: 'not an amend command' }
    const command = parseAmendCommand({ text: message.text, botUsername: config.botUsername })
    if (command.kind === 'not_amend') return { kind: 'ignored', why: 'not an amend command' }
    if (command.kind === 'bad_format') return badFormat(message, enqueue, 'command')

    const request = command.requestId === null ? null : store.get(command.requestId)
    if (command.requestId === null || request === null) {
      replyToMessage(message, `No request #${command.idText}.`, enqueue)
      return { kind: 'amend', source: 'command', result: 'unknown' }
    }
    const next = changed(request, command.change)
    if (next === null) return badFormat(message, enqueue, 'command')
    return applyTerms({ message, requestId: command.requestId, next, source: 'command' }, enqueue)
  }

  function changed(
    request: { amountMinor: number; currency: Terms['currency']; payee: string; reason: string },
    change: AmendChange,
  ): Terms | null {
    const base: Terms = { amountMinor: request.amountMinor, currency: request.currency, payee: request.payee, reason: request.reason }
    if (change.field === 'payee') return { ...base, payee: change.text }
    if (change.field === 'reason') return { ...base, reason: change.text }
    const amount = parseAmount({ text: change.text, currency: request.currency })
    return amount.ok ? { ...base, amountMinor: amount.minor } : null
  }

  function badFormat(message: TgMessage, enqueue: Enqueue, source: 'command' | 'edit'): AmendOutcome {
    const from = message.from
    if (from !== undefined) {
      store.recordCommandRefusal({
        at: new Date((message.edit_date ?? message.date) * 1000),
        code: 'BAD_FORMAT',
        actor: String(from.id),
        source: 'telegram',
      })
    }
    replyToMessage(message, source === 'edit' ? refusalText.badFormat : amendText.badFormat, enqueue)
    return { kind: 'amend', source, result: 'bad_format' }
  }

  function handleEdit(message: TgMessage, enqueue: Enqueue): AmendOutcome {
    if (message.text === undefined || message.from === undefined) return { kind: 'ignored', why: 'not a user text' }
    const requestId = store.requestIdByRequestMessage({ chatId: message.chat.id, messageId: message.message_id })
    if (requestId === null) return { kind: 'ignored', why: 'not an edit of a request' }
    const command = parseRequestCommand({ text: message.text, botUsername: config.botUsername })
    if (command.kind === 'not_a_request') return { kind: 'ignored', why: 'edit is no longer a request' }
    if (command.kind === 'bad_format') return badFormat(message, enqueue, 'edit')
    return applyTerms({ message, requestId, next: command.terms, source: 'edit' }, enqueue)
  }

  return { handleCommand, handleEdit }
}
