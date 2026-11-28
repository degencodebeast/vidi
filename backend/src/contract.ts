export const MONEY_CURRENCIES = ['USD', 'USDC'] as const
export type Currency = (typeof MONEY_CURRENCIES)[number]

export const CURRENCY_SCALES: Record<Currency, number> = { USD: 2, USDC: 6 }
export const CURRENCY_CAPS_MINOR: Record<Currency, number> = { USD: 100, USDC: 10_000_000_000 }

export const TERMS_HASH_ALGORITHM = 'sha256'
export const TERMS_HASH_SEPARATOR = '|'
export const TERMS_HASH_FIELDS = ['amount_minor', 'currency', 'payee_canonical', 'reason_canonical'] as const

export const REQUEST_STATES = ['pending', 'approving', 'approved', 'held', 'consumed', 'refused', 'voided'] as const
export type RequestState = (typeof REQUEST_STATES)[number]
export const FINAL_REQUEST_STATES = ['consumed', 'refused'] as const

export const REQUESTER_KINDS = ['human', 'agent'] as const
export type RequesterKind = (typeof REQUESTER_KINDS)[number]

export type ApprovalRecord = {
  grant_id: string
  terms_hash: string
  decided_by: string
  decided_at: string
  consumed_at: string | null
  receipt_ref: string | null
}

export type RequestRecord = {
  id: number
  requester: string
  requester_kind: RequesterKind
  amount_minor: number
  currency: Currency
  payee: string
  reason: string
  terms_hash: string
  state: RequestState
  chat_id: number
  card_message_id: number | null
  request_message_id: number | null
  request_key: string | null
  created_at: string
  approval: ApprovalRecord | null
}

export type RequestVersion = {
  request_id: number
  version: number
  amount_minor: number
  currency: Currency
  payee: string
  reason: string
  terms_hash: string
  at: string
  by: string
}

export type GrantRecord = {
  grant_id: string
  request_id: number
  version: number
  terms_hash: string
  decided_by: string
  decided_at: string
  consumed_at: string | null
  receipt_ref: string | null
  revoked_at: string | null
  voided_at: string | null
}

export type ApproveAttempt = {
  approve_attempt_id: string
  request_id: number
  version: number
  terms_hash: string
  started_at: string
  ends_at: string
  ended_at: string | null
}

export type PairingRecord = {
  device_token: string
  approver: string
  paired_at: string
}

export type PairCode = {
  code: string
  approver: string
  expires_at: string
  used_at: string | null
}

export const REFUSAL_SOURCES = ['telegram', 'lens', 'voice', 'hook', 'grant', 'consume', 'pair', 'note'] as const
export type RefusalSource = (typeof REFUSAL_SOURCES)[number]

/** §9 (TC74): every refusal of `POST /api/requests/:id/transfer-note` names this source, actor `spender`. */
export const NOTE_REFUSAL_SOURCE = 'note' satisfies RefusalSource

export const REFUSAL_CODES = [
  'OVER_CAP',
  'NOT_APPROVER',
  'NOT_REQUESTER',
  'NOT_ORIGINAL_REQUESTER',
  'ALREADY_DECIDED',
  'STALE_TERMS',
  'BAD_SIGNATURE',
  'BAD_FORMAT',
  'DUPLICATE_REQUEST_KEY',
  'ALREADY_CONSUMED',
  'PAIR_LOCKED',
  'NOT_PAIRED',
  'BAD_PAIR_CODE',
  'VOIDED_AFTER_EDIT',
  'HELD_AFTER_APPROVAL',
  'NOTE_NOT_ALLOWED',
  'TRANSFER_MISMATCH',
] as const
export type RefusalCode = (typeof REFUSAL_CODES)[number]

export const REFUSAL_HTTP_STATUS: Record<RefusalCode, number> = {
  OVER_CAP: 422,
  NOT_APPROVER: 403,
  NOT_REQUESTER: 403,
  NOT_ORIGINAL_REQUESTER: 403,
  ALREADY_DECIDED: 409,
  STALE_TERMS: 409,
  BAD_SIGNATURE: 401,
  BAD_FORMAT: 422,
  DUPLICATE_REQUEST_KEY: 409,
  ALREADY_CONSUMED: 409,
  PAIR_LOCKED: 403,
  NOT_PAIRED: 401,
  BAD_PAIR_CODE: 401,
  VOIDED_AFTER_EDIT: 409,
  HELD_AFTER_APPROVAL: 409,
  NOTE_NOT_ALLOWED: 409,
  // §9 TC83: no answer carries it (the note route still answers 201); the line names a conflict
  // between the reported transfer and the approval.
  TRANSFER_MISMATCH: 409,
}

export type RefusalRecord = {
  at: string
  code: RefusalCode
  http_status: number
  request_id?: number
  actor: string
  source: RefusalSource
}

export type LensPayeeStatus = 'known' | 'new'

export type LensVoided = {
  amount_old_display: string
  amount_new_display: string
  delta_display: string
}

export type LensCard = {
  kind: RequesterKind
  id: number
  amount_display: string
  payee: string
  reason: string
  requester: string
  created_at_display: string
  state: 'pending' | 'approving'
  terms_hash: string
  payee_status: LensPayeeStatus
  payee_last_amount_display?: string
  cap_share_pct: number
  why_asked: boolean
  teammate_reply?: string
  voided?: LensVoided
  /** TC33: present only on a card that was held and is pending again after an amend. */
  asked_again_after_hold?: true
}

export type LensWindow = {
  request_id: number
  kind: 'approve'
  step: number
  steps: number
}

export const LENS_HEARD_ACTIONS = ['approve', 'hold', 'none'] as const
export type LensHeardAction = (typeof LENS_HEARD_ACTIONS)[number]

export type LensHeard = {
  text: string
  delay_ms: number
  action: LensHeardAction
  expires_at: string
}

/** §8 Hold result (TC49): the source a held `last_event` stores. */
export type HoldSource = 'lens' | 'voice' | 'telegram'

export type LensEvent =
  | {
      /** L6 variant "Not approved. Try again." (TC25, TC29): the one-transaction approve rolled back. */
      kind: 'approve_failed'
      request_id: number
    }
  | {
      kind: 'approved'
      request_id: number
      amount_display: string
      payee: string
      decided_at_display: string
      queue_count: number
    }
  | {
      kind: 'held'
      request_id: number
      amount_display: string
      payee: string
      decided_at_display: string
      /** TC49: where the hold came from; a Telegram hold (card button or `/hold`) is `telegram`. */
      source: HoldSource
    }
  | {
      kind: 'held_before_spend'
      request_id: number
      amount_display: string
      payee: string
      decided_at_display: string
      /** TC49: where the hold came from; a Telegram hold (card button or `/hold`) is `telegram`. */
      source: HoldSource
    }
  | {
      kind: 'refused'
      request_id?: number
      code: RefusalCode
      copy_key: string
      fields: Record<string, string>
    }
  | {
      kind: 'pair_locked'
      at_display: string
    }
  | {
      /** L6 "SPEND BLOCKED." (§12 TC77a): a refused consume or grant poll for a known request. */
      kind: 'spend_refused'
      request_id: number
      code: 'ALREADY_CONSUMED' | 'VOIDED_AFTER_EDIT' | 'HELD_AFTER_APPROVAL'
    }

export type LensLastDecision = {
  request_id: number
  state: RequestState
  decided_at_display: string
}

export type LensPayload = {
  paired: true
  queue_count: number
  cards: LensCard[]
  window: LensWindow | null
  heard: LensHeard | null
  last_event: LensEvent | null
  last_decision: LensLastDecision | null
  server_time: string
  version: string
}

export type LensUnpaired = {
  paired: false
  version: string
}

export type LensResponse = LensPayload | LensUnpaired

export const ROUTE_PARAM_KINDS = ['digits', 'hex'] as const
export type RouteParamKind = (typeof ROUTE_PARAM_KINDS)[number]

export const ROUTE_PARAM_PATTERNS: Record<RouteParamKind, RegExp> = {
  digits: /^\d+$/,
  hex: /^[0-9a-f]+$/,
}

export type RouteAuth = 'none' | 'optional_device_token' | 'device_token' | 'hmac'

export type RouteSpec = {
  method: 'GET' | 'POST'
  path: string
  auth: RouteAuth
  path_params: Record<string, RouteParamKind>
  query_params: Record<string, RouteParamKind>
}

export const ROUTES: readonly RouteSpec[] = [
  { method: 'GET', path: '/api/lens', auth: 'optional_device_token', path_params: {}, query_params: { after: 'hex' } },
  {
    method: 'POST',
    path: '/api/requests/:id/decision',
    auth: 'device_token',
    path_params: { id: 'digits' },
    query_params: {},
  },
  {
    method: 'POST',
    path: '/api/voice',
    auth: 'device_token',
    path_params: {},
    query_params: { request_id: 'digits', terms_hash: 'hex' },
  },
  { method: 'POST', path: '/api/pair', auth: 'none', path_params: {}, query_params: {} },
  {
    method: 'GET',
    path: '/api/requests/:id/grant',
    auth: 'none',
    path_params: { id: 'digits' },
    query_params: { terms_hash: 'hex' },
  },
  {
    method: 'POST',
    path: '/api/requests/:id/consume',
    auth: 'none',
    path_params: { id: 'digits' },
    query_params: {},
  },
  { method: 'POST', path: '/hook/request', auth: 'hmac', path_params: {}, query_params: {} },
]

export function isPathSafeParam(kind: RouteParamKind, value: string): boolean {
  return ROUTE_PARAM_PATTERNS[kind].test(value)
}
