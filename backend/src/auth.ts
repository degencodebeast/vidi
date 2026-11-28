import type { IncomingMessage } from 'node:http'
import type { Pairing } from './pairing.ts'
import type { PairedDevice } from './store.ts'

/** §8: the lens sends its device token in this header (CORS allows it). */
export const DEVICE_TOKEN_HEADER = 'x-device-token'

export type DeviceAuth =
  | { paired: false }
  | {
      paired: true
      device: PairedDevice
      /** The token's approver is on the allowlist now; else a decision answers `403 NOT_APPROVER`. */
      approver: boolean
    }

/**
 * §8 auth by route. A missing, repeated or unknown token is unpaired. The decision route answers
 * that with `401 NOT_PAIRED` before it reads the request id or the body (§4 EO step 0); the lens
 * long poll answers `{paired: false}`.
 */
export function authenticate({
  req,
  pairing,
  approvers,
}: {
  req: IncomingMessage
  /** No pairing service wired (a server with no Telegram): every caller is unpaired. */
  pairing: Pairing | undefined
  approvers: readonly string[]
}): DeviceAuth {
  const header = req.headers[DEVICE_TOKEN_HEADER]
  const token = typeof header === 'string' ? header.trim() : ''
  if (token === '' || pairing === undefined) return { paired: false }
  const device = pairing.device(token)
  if (device === null) return { paired: false }
  return { paired: true, device, approver: approvers.includes(device.approver) }
}
