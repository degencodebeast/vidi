import { isCurrency, parseAmount } from './money.ts'
import { plainOneLine } from './plainText.ts'
import type { Terms } from './terms.ts'

export type RequestCommand =
  | { kind: 'not_a_request' }
  | { kind: 'bad_format' }
  | { kind: 'terms'; terms: Terms }

export const REQUEST_FORM = '/request <amount> <USD|USDC> to <payee>: <reason>'

const COMMAND = /^\/request(?:@(\w+))?(?:\s+([\s\S]*))?$/
const BODY = /^(\S+)\s+(\S+)\s+to\s+([^:]+)\s*:\s*(.+)$/i

export function parseRequestCommand({ text, botUsername }: { text: string; botUsername: string }): RequestCommand {
  const command = COMMAND.exec(text.trim())
  if (!command) return { kind: 'not_a_request' }
  const addressedTo = command[1]
  if (addressedTo !== undefined && addressedTo.toLowerCase() !== botUsername.toLowerCase()) {
    return { kind: 'not_a_request' }
  }
  const body = BODY.exec((command[2] ?? '').trim())
  if (!body) return { kind: 'bad_format' }
  const [, amountText = '', currencyText = '', payee = '', reason = ''] = body
  const currency = currencyText.toUpperCase()
  if (!isCurrency(currency)) return { kind: 'bad_format' }
  const amount = parseAmount({ text: amountText, currency })
  if (!amount.ok) return { kind: 'bad_format' }
  const payeeText = plainOneLine(payee, 'payee')
  const reasonText = plainOneLine(reason, 'reason')
  if (payeeText === null || reasonText === null) return { kind: 'bad_format' }
  return { kind: 'terms', terms: { amountMinor: amount.minor, currency, payee: payeeText, reason: reasonText } }
}
