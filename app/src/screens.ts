import {
  CARD_HELP, CARD_HELP_MIC_OFF, RESULT_HELP_MIC_OFF, L0_BANNER, L10_TEXT, L11_TEXT, L5_BANNER, RESULT_HELP,
  approveFailedText, bannerText, cardBodyText, eventCopy, heardText, lastLineText, voidedBodyText, whyBannerText, whyBodyText, type LensCard, type LensState, type LensView,
} from './lensCopy.ts'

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

/**
 * Screen choice, first match wins (contract section 8): L11 > L10 > a result screen from `last_event`
 * (L3, L4, L4a, L6, L6 spend blocked, L9, approve_failed) > the card view (L5 if `voided`, else L7 if `why_asked`, else L1) > L0.
 * `window` is always null in this build, so no confirming screen exists. `heard` takes the status line of
 * whichever of these is drawn; a heard `none` (L8) is not drawn under a result screen.
 */
export function screenFor(state: LensState, index: number, micMuted = false): Screen {
  if (state.kind === 'down') return { banner: NONE, body: { text: L11_TEXT, color: 4 }, status: NONE, help: NONE }
  if (state.kind === 'unpaired') return { banner: NONE, body: { text: L10_TEXT, color: 4 }, status: NONE, help: NONE }
  const screen = viewScreen(state.view, index, micMuted)
  const heard = heardText(state.view.heard)
  if (heard === '') return screen
  // L8: a word that decided nothing. Under a result screen the result wins; the status line already says what to do, so the card help stays.
  if (state.view.heard?.action === 'none') {
    return state.view.last_event !== null ? screen : { ...screen, status: { text: heard, color: 3 } }
  }
  return { ...screen, status: { text: heard, color: 2 } }
}

/** The result screen for `last_event` (L3, L4, L4a, L6, L6 spend blocked, L9, approve_failed), or `null` when the event draws none. */
function resultScreen({ last_event }: LensView): Screen | null {
  if (last_event === null) return null
  if (last_event.kind === 'approve_failed') {
    return { banner: NONE, body: { text: approveFailedText(last_event.request_id), color: 4 }, status: NONE, help: { text: RESULT_HELP, color: 1 } }
  }
  const copy = eventCopy(last_event)
  if (copy === null) return null
  return { banner: { text: copy.banner, color: copy.bannerColor }, body: { text: copy.body, color: copy.bodyColor }, status: NONE, help: NONE }
}

/**
 * The card this state draws at `index` (L1, L5, L7), or `null` when no card is drawn: L0, L10, L11
 * or a result screen. Lens gestures act on this card and no other, from the render, never on a later list.
 */
export function shownCard(state: LensState, index: number): LensCard | null {
  if (state.kind !== 'view' || resultScreen(state.view) !== null) return null
  return state.view.cards[clampIndex(index, state.view.cards.length)] ?? null
}

function viewScreen(view: LensView, index: number, micMuted: boolean): Screen {
  const { cards, queue_count, last_decision } = view
  const resultHelp = micMuted ? RESULT_HELP_MIC_OFF : RESULT_HELP
  const result = resultScreen(view)
  if (result !== null) return result
  const at = clampIndex(index, cards.length)
  const card = cards[at]
  if (card === undefined) {
    return {
      banner: { text: L0_BANNER, color: 3 },
      body: { text: '0 pending.', color: 4 },
      status: { text: lastLineText(last_decision), color: 2 },
      help: NONE,
    }
  }
  if (card.voided !== undefined) {
    // L5 reads across a room: only the banner is at full brightness.
    return { banner: { text: L5_BANNER, color: 4 }, body: { text: voidedBodyText(card, card.voided), color: 3 }, status: NONE, help: { text: resultHelp, color: 1 } }
  }
  if (card.why_asked) {
    return { banner: { text: whyBannerText(card), color: 3 }, body: { text: whyBodyText(card), color: 4 }, status: NONE, help: { text: resultHelp, color: 1 } }
  }
  return {
    banner: { text: bannerText(card, at, queue_count), color: card.payee_status === 'new' ? 4 : 3 },
    body: { text: cardBodyText(card), color: 4 },
    status: NONE,
    help: { text: micMuted ? CARD_HELP_MIC_OFF : CARD_HELP, color: 1 },
  }
}

/** The panes that differ from what the lens already shows (`null`: nothing shown yet, so all four). */
export function paneChanges(shown: Screen | null, next: Screen): Array<{ key: PaneKey; pane: Pane }> {
  return (Object.keys(CONTAINERS) as PaneKey[])
    .filter(key => shown === null || shown[key].text !== next[key].text || shown[key].color !== next[key].color)
    .map(key => ({ key, pane: next[key] }))
}
