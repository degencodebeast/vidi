import { formatAmount } from './money.ts'
import type { StoredRequest } from './store.ts'
import { termsId } from './terms.ts'
import { REQUEST_FORM } from './requestCommand.ts'

export function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })
}

/** The bot's own card in the group (design pack, Telegram card, Pending). */
export function pendingCardText(r: StoredRequest): string {
  const amount = formatAmount({ minor: r.amountMinor, currency: r.currency })
  return `[PENDING] #${r.id} | ${amount} -> ${r.payee} | ${r.reason} | from ${r.requesterName} ${clock(r.createdAt)} | terms #${termsId(r.termsHash)}\nTest data. No real payments.`
}

export const refusalText = {
  badFormat: `Refused: bad format. Use: ${REQUEST_FORM}`,
  notRequester: 'Refused: only allowlisted requesters can post requests.',
  overCap: ({ amount, cap }: { amount: string; cap: string }) => `Refused: ${amount} is over the cap of ${cap}.`,
} as const
