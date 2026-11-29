import type { LensCard, LensState } from './lensCopy.ts'
import { shownCard } from './screens.ts'

/**
 * Lens input: the map from a gesture to an action, and the decision call.
 *
 * TC44: the approve window and the 2-second cancel are cut. The lens contract has `window` always
 * null, so a tap commits at once and there is no swipe-cancel and no window handling here.
 *
 * Target rule: every decision sends the request id and terms hash of the card drawn at the moment of
 * the gesture, taken from the render (`drawnTarget`), never from a list index looked up after a refresh.
 */

/** The card a gesture acts on: what the lens drew. */
export type Target = { requestId: number; termsHash: string }

export type Gesture =
  | { kind: 'tap' }
  | { kind: 'swipe'; step: 1 | -1 }
  | { kind: 'long_press' }
  | { kind: 'double_press' }
  | { kind: 'menu'; itemID: number }

export type DecisionAction = 'approve' | 'hold' | 'why'

export type LensAction =
  | { kind: 'decide'; action: DecisionAction; target: Target }
  | { kind: 'move'; step: 1 | -1 }
  /** The firmware draws the menu; the lens only keeps the card the person was looking at. */
  | { kind: 'open_menu'; target: Target | null }
  | { kind: 'toggle_mic' }
  | { kind: 'exit' }
  | { kind: 'none' }

/** The long-press menu (TC46). The names fit the firmware limit of 32 bytes; ids are non-zero and unique. */
export const MENU_ITEMS = [
  { itemID: 1, itemName: 'Hold payment' },
  { itemID: 2, itemName: 'Ask why?' },
  { itemID: 4, itemName: 'Mic on/off' },
  { itemID: 3, itemName: 'Back' },
] as const

/** The menu item that turns the mic off and on. */
export const MIC_ITEM_ID = 4

const MENU_DECISION: Readonly<Record<number, DecisionAction>> = { 1: 'hold', 2: 'why' }

/** The card the lens draws now for this state and swipe index, as a target; `null` when no card is drawn. */
export function drawnTarget(state: LensState, index: number): Target | null {
  const card: LensCard | null = shownCard(state, index)
  return card === null ? null : { requestId: card.id, termsHash: card.terms_hash }
}

/** What each gesture does. `target` is the card drawn when the gesture happened. */
export function actionFor(gesture: Gesture, target: Target | null): LensAction {
  switch (gesture.kind) {
    case 'tap':
      return target === null ? { kind: 'none' } : { kind: 'decide', action: 'approve', target }
    case 'swipe':
      return { kind: 'move', step: gesture.step }
    case 'long_press':
      return { kind: 'open_menu', target }
    case 'double_press':
      // The Even review rule: double press exits the root page and is never an action.
      return { kind: 'exit' }
    case 'menu': {
      // The mic switch is a lens setting: it needs no card and sends nothing to the backend.
      if (gesture.itemID === MIC_ITEM_ID) return { kind: 'toggle_mic' }
      const action = MENU_DECISION[gesture.itemID]
      return action === undefined || target === null ? { kind: 'none' } : { kind: 'decide', action, target }
    }
  }
}

/**
 * The card a menu choice acts on. `seen` is what the long press saw: a target, `null` when it saw no
 * card (a result screen, L0, L10, L11), or `undefined` when no long press was seen. After a long press the
 * choice acts on `seen` only, so a card that draws under the open menu is never decided; but while the screen
 * draws no card at the choice, nothing is sent. With no long press it acts on the card drawn now.
 */
export function menuChoiceTarget(seen: Target | null | undefined, drawnNow: Target | null): Target | null {
  if (seen === undefined) return drawnNow
  // The screen draws no card (a result, L10, L11, the unknown-approve lines, empty): nothing is sent.
  return drawnNow === null ? null : seen
}

/**
 * While a long-press target is stored (`!== undefined`) the menu is open: tap and swipe do nothing, so
 * neither approves nor moves the card under the menu. A menu choice, a new long press and a double press go through.
 *
 * This fails safe: an approve moves money, so if the firmware closes the menu with no choice event, the lens
 * ignores taps rather than approving the card under a menu the person may not see. A stuck menu costs a
 * recovery, never a spend. To recover: long press, then Back.
 */
export function menuBlocks(gesture: Gesture, menuTarget: Target | null | undefined): boolean {
  return menuTarget !== undefined && (gesture.kind === 'tap' || gesture.kind === 'swipe')
}

/** The stored menu target after a gesture: a long press stores the card drawn, a menu choice clears it, the rest leave it. */
export function menuTargetAfter(menuTarget: Target | null | undefined, gesture: Gesture, drawnNow: Target | null): Target | null | undefined {
  if (gesture.kind === 'long_press') return drawnNow
  return gesture.kind === 'menu' ? undefined : menuTarget
}

export const menuGesture = (itemID: number): Gesture => ({ kind: 'menu', itemID })

/** The part of an Even Hub event this reads, so a test can pass a plain object. */
export type InputEvent = {
  sysEvent?: { eventType?: number }
  textEvent?: { eventType?: number }
  menuItemClickEvent?: { itemID?: number }
}

// OsEventTypeList values (even_hub_sdk), kept as numbers so this module loads with no SDK. A test pins them to the enum.
const CLICK = 0
const SCROLL_TOP = 1
const SCROLL_BOTTOM = 2
const DOUBLE_CLICK = 3
const LONG_PRESS = 9

/** CLICK_EVENT is 0 and may arrive as `undefined`; it only counts inside an envelope, so an empty event is no tap. */
function typeOf(envelope?: { eventType?: number }): number | null {
  return envelope === undefined ? null : (envelope.eventType ?? CLICK)
}

/** The gesture an event carries, or `null` for anything else (release, foreground, exit, audio). */
export function gestureOf(event: InputEvent): Gesture | null {
  const click = event.menuItemClickEvent
  if (click !== undefined) return typeof click.itemID === 'number' ? menuGesture(click.itemID) : null
  const types = [typeOf(event.sysEvent), typeOf(event.textEvent)]
  if (types.includes(DOUBLE_CLICK)) return { kind: 'double_press' }
  if (types.includes(LONG_PRESS)) return { kind: 'long_press' }
  if (types.includes(SCROLL_BOTTOM)) return { kind: 'swipe', step: 1 }
  if (types.includes(SCROLL_TOP)) return { kind: 'swipe', step: -1 }
  if (types.includes(CLICK)) return { kind: 'tap' }
  return null
}

const DECISION_TIMEOUT_MS = 10_000
const inFlight = new Set<string>()

/** A wait on the browser's own timer (`AbortSignal.timeout`): the SDK's shadow timers do not fire in the simulator. */
export const signalWait = (ms: number): Promise<void> => new Promise(resolve => AbortSignal.timeout(ms).addEventListener('abort', () => resolve(), { once: true }))

/**
 * `POST /api/requests/:id/decision {action, terms_hash}` (contract section 8). The answer is not read:
 * the screen changes through the long poll (`last_event`). The same decision is not sent twice while
 * the first is in flight. Returns the HTTP status, `'skipped'` for that duplicate, or `'failed'` when
 * the backend is out of reach or gives no answer within 10 s. The limit is a race with `wait`, so a call
 * whose fetch ignores its signal still ends and frees the next tap.
 */
export async function sendDecision(input: {
  backend: string
  fetchFn: typeof fetch
  action: DecisionAction
  target: Target
  wait?: (ms: number) => Promise<void>
}): Promise<number | 'skipped' | 'failed'> {
  const { backend, fetchFn, action, target, wait = signalWait } = input
  const key = `${target.requestId}:${target.termsHash}:${action}`
  if (inFlight.has(key)) return 'skipped'
  inFlight.add(key)
  const own = new AbortController()
  try {
    const call = fetchFn(`${backend}/api/requests/${target.requestId}/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, terms_hash: target.termsHash }),
      signal: own.signal,
    }).then(response => response.status)
    // A timer that throws or rejects is out: the call alone then decides, and the limit never fires by mistake.
    const limit = Promise.resolve().then(() => wait(DECISION_TIMEOUT_MS)).then(() => 'failed' as const, () => new Promise<never>(() => {}))
    return await Promise.race([call, limit])
  } catch {
    return 'failed'
  } finally {
    own.abort()
    inFlight.delete(key)
  }
}
