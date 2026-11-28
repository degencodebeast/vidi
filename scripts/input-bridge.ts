// Demo helper for filming: key presses in a focused terminal drive the simulator's ring input.
// Right arrow and PageDown tap; Left arrow and PageUp swipe. Tests never use it.
//   SIM_URL=http://127.0.0.1:9898 node scripts/input-bridge.ts

export const KEY_BYTES = {
  right: '\u001b[C',
  left: '\u001b[D',
  pageDown: '\u001b[6~',
  pageUp: '\u001b[5~',
  ctrlC: '\u0003',
} as const

export type BridgeAction = 'click' | 'down' | 'exit'

/** Maps the bytes of one key press to a simulator input action, or null for a key that does nothing. */
export function actionForKey(bytes: string): BridgeAction | null {
  switch (bytes) {
    case KEY_BYTES.right:
    case KEY_BYTES.pageDown:
      return 'click'
    case KEY_BYTES.left:
    case KEY_BYTES.pageUp:
      return 'down'
    case KEY_BYTES.ctrlC:
      return 'exit'
    default:
      return null
  }
}

/** The simulator is local only: accept 127.0.0.1 and localhost, nothing else. */
export function checkSimUrl(raw: string): boolean {
  try {
    const { protocol, hostname } = new URL(raw)
    return (protocol === 'http:' || protocol === 'https:') && (hostname === '127.0.0.1' || hostname === 'localhost')
  } catch {
    return false
  }
}

async function main(): Promise<number> {
  const simUrl = process.env.SIM_URL ?? 'http://127.0.0.1:9898'
  if (!checkSimUrl(simUrl)) {
    console.error(`Refused: SIM_URL must be on 127.0.0.1 or localhost (got ${simUrl}).`)
    return 1
  }
  const stdin = process.stdin
  const raw = stdin.isTTY
  if (raw) stdin.setRawMode(true)
  stdin.setEncoding('utf8')
  stdin.resume()
  console.log(`Input bridge to ${simUrl}. Right/PageDown = tap, Left/PageUp = swipe, Ctrl+C = exit.`)

  const restore = () => { if (raw) stdin.setRawMode(false); stdin.pause() }
  return await new Promise<number>(resolve => {
    stdin.on('data', (chunk: string) => {
      const action = actionForKey(chunk)
      if (action === 'exit') { restore(); resolve(0); return }
      if (action === null) return
      fetch(`${simUrl}/api/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action }),
      }).then(r => console.log(`${action}: ${r.status}`), e => console.error(`${action}: failed (${(e as Error).message})`))
    })
    stdin.on('end', () => { restore(); resolve(0) })
    process.on('SIGTERM', () => { restore(); resolve(0) })
  })
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = await main()
}
