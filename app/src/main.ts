import {
  waitForEvenAppBridge,
  TextContainerProperty,
  CreateStartUpPageContainer,
  TextContainerUpgrade,
  OsEventTypeList,
} from '@evenrealities/even_hub_sdk'
import { BACKEND_DOWN_TEXT, isLensView, lensText } from './lensCopy.ts'

const BACKEND = import.meta.env.VITE_AOH_BACKEND_URL ?? 'http://localhost:8787'
const POLL_MS = 3_000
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

async function poll(): Promise<void> {
  try {
    const response = await fetch(`${BACKEND}/api/lens`, { signal: AbortSignal.timeout(2_500) })
    const body: unknown = await response.json()
    // Never show a stale request as pending: anything but a valid view is "backend down".
    show(response.ok && isLensView(body) ? lensText(body) : BACKEND_DOWN_TEXT)
  } catch {
    show(BACKEND_DOWN_TEXT)
  }
}

await poll()
const timer = setInterval(() => void poll(), POLL_MS)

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
    clearInterval(timer)
    unsubscribe()
  }
})
