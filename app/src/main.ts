import {
  waitForEvenAppBridge,
  TextContainerProperty,
  CreateStartUpPageContainer,
  TextContainerUpgrade,
  OsEventTypeList,
} from '@evenrealities/even_hub_sdk'
import { BACKEND_DOWN_TEXT, isLensView, lensText } from './lensCopy.ts'

const BACKEND = import.meta.env.VITE_AOH_BACKEND_URL ?? 'http://localhost:8787'
const REQUEST_TIMEOUT_MS = 25_000
const RETRY_MS = 2_000
const CONTAINER = { containerID: 1, containerName: 'main' } as const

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

/** Long poll: the backend answers at once on a change, else holds the request up to 20 s. No interval timer. */
async function follow(): Promise<void> {
  let version = ''
  while (running) {
    try {
      const response = await fetch(`${BACKEND}/api/lens?after=${encodeURIComponent(version)}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
      const body: unknown = await response.json()
      if (!response.ok || !isLensView(body)) throw new Error('bad lens view')
      version = body.version
      show(lensText(body))
    } catch {
      // Never show a stale request as pending.
      version = ''
      show(BACKEND_DOWN_TEXT)
      await pause(RETRY_MS)
    }
  }
}

void follow()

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
