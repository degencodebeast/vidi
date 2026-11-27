import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  REFUSAL_HTTP_STATUS,
  type RefusalCode,
  type RefusalRecord,
  type RefusalSource,
} from './contract.ts'

export type RefusalLogInput = {
  at: string
  code: RefusalCode
  request_id?: number
  actor: string
  source: RefusalSource
}

/**
 * Builds one §9 refusal line from the decision module's own fields. The HTTP status always comes
 * from the contract table, so a line can never disagree with the code it names.
 */
export function refusalRecord(input: RefusalLogInput): RefusalRecord {
  const base = {
    at: input.at,
    code: input.code,
    http_status: REFUSAL_HTTP_STATUS[input.code],
  }
  return input.request_id === undefined
    ? { ...base, actor: input.actor, source: input.source }
    : { ...base, request_id: input.request_id, actor: input.actor, source: input.source }
}

/**
 * The one writer of `refusals.log` (§9, §12 W1): JSON Lines, one object per refusal. The decision
 * store appends inside the same transaction that writes the refusal row, so the database and the
 * log cannot drift. A store opened without a path keeps no file and is used by tests that only
 * read the `refusals` table.
 */
export class RefusalLog {
  readonly #path: string | null

  constructor(path?: string | null) {
    this.#path = path ?? null
    if (this.#path !== null) mkdirSync(dirname(this.#path), { recursive: true })
  }

  get path(): string | null {
    return this.#path
  }

  append(record: RefusalRecord): void {
    if (this.#path === null) return
    appendFileSync(this.#path, `${JSON.stringify(record)}\n`, 'utf8')
  }
}
