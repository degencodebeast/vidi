export const CURRENCIES = ['USD', 'USDC'] as const
export type Currency = (typeof CURRENCIES)[number]

const SCALE: Record<Currency, number> = { USD: 2, USDC: 6 }

export function isCurrency(value: string): value is Currency {
  return (CURRENCIES as readonly string[]).includes(value)
}

export function scaleOf(currency: Currency): number {
  return SCALE[currency]
}

type AmountResult = { ok: true; minor: number } | { ok: false }

const AMOUNT = /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?$/

/** Parses "7800", "7,800" or "7800.50" into integer minor units, with no floating point. */
export function parseAmount({ text, currency }: { text: string; currency: Currency }): AmountResult {
  const match = AMOUNT.exec(text.trim())
  if (!match) return { ok: false }
  const whole = (match[1] ?? '').replaceAll(',', '')
  const fraction = match[2] ?? ''
  const scale = scaleOf(currency)
  if (fraction.length > scale) return { ok: false }
  const minor = BigInt(whole) * 10n ** BigInt(scale) + BigInt(fraction.padEnd(scale, '0') || '0')
  if (minor <= 0n || minor > BigInt(Number.MAX_SAFE_INTEGER)) return { ok: false }
  return { ok: true, minor: Number(minor) }
}

/** "7,800 USDC" for the team currency, "USD 0.08" for agent budgets. Trailing zero decimals are dropped. */
export function formatAmount({ minor, currency }: { minor: number; currency: Currency }): string {
  const scale = scaleOf(currency)
  const divisor = 10n ** BigInt(scale)
  const value = BigInt(minor)
  const whole = (value / divisor).toLocaleString('en-US')
  const fraction = (value % divisor).toString().padStart(scale, '0').replace(/0+$/, '')
  const shownFraction = currency === 'USD' && fraction.length > 0 ? fraction.padEnd(2, '0') : fraction
  const number = shownFraction ? `${whole}.${shownFraction}` : whole
  return currency === 'USD' ? `USD ${number}` : `${number} ${currency}`
}
