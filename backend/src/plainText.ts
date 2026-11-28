/**
 * §7: a payee and a reason are one line of plain text. Refused: control characters (C0, DEL and
 * C1, which include line breaks and tab), the line and paragraph separators, every character with
 * the Unicode property Bidi_Control (U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069)
 * and the zero-width characters, so a value cannot add a fake line or reorder the card text.
 */
const BIDI_CONTROL = /^\p{Bidi_Control}$/u

/** The other refused code point ranges, both ends included. */
const REFUSED_RANGES: readonly (readonly [number, number])[] = [
  [0x00, 0x1f], // C0 controls: line feed, carriage return, tab and the rest
  [0x7f, 0x9f], // DEL and the C1 controls
  [0x180e, 0x180e], // Mongolian vowel separator (zero width)
  [0x200b, 0x200d], // zero-width space, non-joiner, joiner
  [0x2028, 0x2029], // line and paragraph separators
  [0x2060, 0x2060], // word joiner (zero width)
  [0xfeff, 0xfeff], // zero-width no-break space
]

function refused(char: string): boolean {
  if (BIDI_CONTROL.test(char)) return true
  const point = char.codePointAt(0) ?? 0
  return REFUSED_RANGES.some(([low, high]) => point >= low && point <= high)
}

/** Most characters after the collapse, counted in Unicode code points (an emoji counts as one). */
export const MAX_LENGTH = { payee: 40, reason: 80 } as const

export type PlainField = keyof typeof MAX_LENGTH

/**
 * The stored form of a payee or reason, or null for BAD_FORMAT: trimmed, with each run of
 * whitespace collapsed to one space. §2 collapses the same runs for the terms hash, so the
 * collapse never changes the hash of the same visible terms.
 */
export function plainOneLine(text: string, field: PlainField): string | null {
  if ([...text].some(refused)) return null
  const collapsed = text.trim().replace(/\s+/gu, ' ')
  if (collapsed === '') return null
  return [...collapsed].length <= MAX_LENGTH[field] ? collapsed : null
}

/** Display form of a stored value: each refused character shows as "?", none is deleted. */
export function shownPlain(text: string): string {
  return [...text].map((char) => (refused(char) ? '?' : char)).join('')
}
