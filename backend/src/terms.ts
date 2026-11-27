import { createHash } from 'node:crypto'
import type { Currency } from './money.ts'

export type Terms = {
  amountMinor: number
  currency: Currency
  payee: string
  reason: string
}

const collapse = (text: string): string => text.trim().replace(/\s+/g, ' ')

/** SHA-256 of `amount_minor|currency|payee_canonical|reason_canonical` (frozen fields, section 2). */
export function termsHash(terms: Terms): string {
  const canonical = [
    String(terms.amountMinor),
    terms.currency,
    collapse(terms.payee).toLowerCase(),
    collapse(terms.reason),
  ].join('|')
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

/** Display only. Never compare it. */
export function termsId(hash: string): string {
  return hash.slice(0, 4)
}
