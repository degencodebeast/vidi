import {
  waitForEvenAppBridge,
  TextContainerProperty,
  CreateStartUpPageContainer,
  TextContainerUpgrade,
  OsEventTypeList,
} from '@evenrealities/even_hub_sdk'
import { BACKEND_DOWN_TEXT, UNPAIRED_TEXT, lensText, lensViewFrom } from './lensCopy.ts'
import { PAIR_MESSAGES, authedFetch, codeFromSearch, loadToken, pairingPageNeeded, submitCode } from './pairing.ts'

const BACKEND = import.meta.env.VITE_AOH_BACKEND_URL ?? 'http://localhost:8787'
const REQUEST_TIMEOUT_MS = 25_000
const RETRY_MS = 2_000
const CONTAINER = { containerID: 1, containerName: 'main' } as const

const storage = window.localStorage
/** Every lens call goes through this, so `X-Device-Token` is on each one. */
const lensFetch = authedFetch(fetch, () => loadToken(storage))

const bridge = await waitForEvenAppBridge()

let shown = 'Loading requests...'
await bridge.createStartUpPageContainer(
  new CreateStartUpPageContainer({
    containerTotalNum: 1,
    textObject: [
      new TextContainerProperty({
        xPosition: 0,
        yPosition: 0,
        width: 576,
        height: 288,
        borderWidth: 0,
        borderColor: 5,
        paddingLength: 4,
        ...CONTAINER,
        content: shown,
        isEventCapture: 1,
      }),
    ],
  }),
)

/** Updates the one text container in place, and only when the text changed (no flicker, no wasted Bluetooth writes). */
function show(text: string): void {
  if (text === shown) return
  shown = text
  bridge.textContainerUpgrade(new TextContainerUpgrade({ ...CONTAINER, content: text }))
}

/**
 * Waits without window.setTimeout. The Even Hub SDK replaces window timers in the WebView with
 * "shadow timers" that the simulator never ticks; AbortSignal.timeout uses the browser's own timer.
 */
function pause(ms: number): Promise<void> {
  return new Promise(resolve => AbortSignal.timeout(ms).addEventListener('abort', () => resolve(), { once: true }))
}

let running = true
/** Ends the poll in flight, so a new pairing shows on the lens at once. */
let restart: AbortController | null = null

/** Long poll: the backend answers at once on a change, else holds the request up to 20 s. No interval timer. */
async function follow(): Promise<void> {
  let version = ''
  while (running) {
    const own = new AbortController()
    restart = own
    try {
      const signal = AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), own.signal])
      const response = await lensFetch(`${BACKEND}/api/lens?after=${encodeURIComponent(version)}`, { signal })
      const answer = lensViewFrom(await response.json())
      if (!response.ok || answer === null) throw new Error('bad lens view')
      if (answer.kind === 'unpaired') {
        version = answer.version
        show(UNPAIRED_TEXT)
        mountPairingPage(false)
      } else {
        version = answer.view.version
        show(lensText(answer.view))
      }
    } catch {
      version = ''
      // A new pairing aborts the poll on purpose; that is not a lost backend.
      if (own.signal.aborted) continue
      // Never show a stale request as pending.
      show(BACKEND_DOWN_TEXT)
      await pause(RETRY_MS)
    }
  }
}

void follow()

let pairingMounted = false

/** The pairing page: shown on the phone while no token is stored or the lens reads as unpaired; a new pairing replaces the token. */
function mountPairingPage(lensPaired: boolean | null): void {
  const root = document.getElementById('app')
  if (root === null || pairingMounted || !pairingPageNeeded(storage, lensPaired)) return
  pairingMounted = true
  root.replaceChildren()
  const form = document.createElement('form')
  const label = document.createElement('label')
  label.textContent = 'Pairing code from the bot (send /pair in a private chat)'
  label.style.display = 'block'
  const input = document.createElement('input')
  input.inputMode = 'numeric'
  input.autocomplete = 'one-time-code'
  input.maxLength = 6
  input.style.cssText = 'font-size:24px;width:8em;text-align:center;margin:12px 0;display:block'
  const button = document.createElement('button')
  button.type = 'submit'
  button.textContent = 'Pair'
  button.style.cssText = 'font-size:18px;padding:6px 20px'
  const message = document.createElement('p')
  message.setAttribute('role', 'status')
  form.append(label, input, button, message)
  root.append(form)

  async function attempt(code: string): Promise<void> {
    button.disabled = true
    const outcome = await submitCode({ backend: BACKEND, code, fetchFn: fetch, storage })
    if (outcome.ok) {
      pairingMounted = false
      root?.replaceChildren('Paired. Check the glasses display. Test data only.')
      restart?.abort()
      return
    }
    message.textContent = PAIR_MESSAGES[outcome.code]
    button.disabled = false
  }
  form.addEventListener('submit', event => {
    event.preventDefault()
    void attempt(input.value.trim())
  })
  const offered = codeFromSearch(window.location.search)
  if (offered !== null) {
    // The code leaves the address bar at once; it works once.
    window.history.replaceState(null, '', window.location.pathname)
    input.value = offered
    void attempt(offered)
  }
}
mountPairingPage(null)

// CLICK_EVENT is 0 and may arrive as `undefined`; resolve the default inside the envelope check
// so events without that envelope never read as a tap (kept from the template).
function eventTypeOf(envelope?: { eventType?: OsEventTypeList }): OsEventTypeList | null {
  if (!envelope) return null
  return envelope.eventType ?? OsEventTypeList.CLICK_EVENT
}

const unsubscribe = bridge.onEvenHubEvent(event => {
  const sysType = eventTypeOf(event.sysEvent)
  const textType = eventTypeOf(event.textEvent)
  if (sysType === OsEventTypeList.DOUBLE_CLICK_EVENT || textType === OsEventTypeList.DOUBLE_CLICK_EVENT) {
    bridge.shutDownPageContainer(1)
    return
  }
  if (sysType === OsEventTypeList.SYSTEM_EXIT_EVENT || sysType === OsEventTypeList.ABNORMAL_EXIT_EVENT) {
    running = false
    unsubscribe()
  }
})
