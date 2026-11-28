import { CARD_HELP, L0_BANNER, L10_TEXT, L11_TEXT, bannerText, cardBodyText, lastLineText, type LensState } from './lensCopy.ts'

/** The four fixed containers, made once at start-up. Positions are the spec's; only `body` takes touch events. */
export const CONTAINERS = {
  banner: { id: 1, name: 'banner', x: 0, y: 0, width: 576, height: 64, borderWidth: 1, isEventCapture: 0 },
  body: { id: 2, name: 'body', x: 0, y: 76, width: 576, height: 132, borderWidth: 0, isEventCapture: 1 },
  status: { id: 3, name: 'status', x: 0, y: 212, width: 576, height: 34, borderWidth: 0, isEventCapture: 0 },
  help: { id: 4, name: 'help', x: 0, y: 252, width: 576, height: 36, borderWidth: 0, isEventCapture: 0 },
} as const

export type PaneKey = keyof typeof CONTAINERS

/** One container's text and its one brightness (`textColor` 0 to 4) for this screen. */
export type Pane = { text: string; color: number }
export type Screen = Record<PaneKey, Pane>

const NONE: Pane = { text: '', color: 0 }

/** The lens index stays on a real card, also after the queue shrinks. */
export function clampIndex(index: number, cardCount: number): number {
  return Math.max(0, Math.min(index, cardCount - 1))
}

/** Screen choice for the screens this build draws: L11 > L10 > card view (L1, L1a) > L0. */
export function screenFor(state: LensState, index: number): Screen {
  if (state.kind === 'down') return { banner: NONE, body: { text: L11_TEXT, color: 4 }, status: NONE, help: NONE }
  if (state.kind === 'unpaired') return { banner: NONE, body: { text: L10_TEXT, color: 4 }, status: NONE, help: NONE }
  const { cards, queue_count, last_decision } = state.view
  const card = cards[clampIndex(index, cards.length)]
  if (card === undefined) {
    return {
      banner: { text: L0_BANNER, color: 3 },
      body: { text: '0 pending.', color: 4 },
      status: { text: lastLineText(last_decision), color: 2 },
      help: NONE,
    }
  }
  return {
    banner: { text: bannerText(card, clampIndex(index, cards.length), queue_count), color: card.kind === 'human' && card.payee_status === 'new' ? 4 : 3 },
    body: { text: cardBodyText(card), color: 4 },
    status: NONE,
    help: { text: CARD_HELP, color: 1 },
  }
}

/** The panes that differ from what the lens already shows (`null`: nothing shown yet, so all four). */
export function paneChanges(shown: Screen | null, next: Screen): Array<{ key: PaneKey; pane: Pane }> {
  return (Object.keys(CONTAINERS) as PaneKey[])
    .filter(key => shown === null || shown[key].text !== next[key].text || shown[key].color !== next[key].color)
    .map(key => ({ key, pane: next[key] }))
}
