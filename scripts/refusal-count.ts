import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import {
  REFUSAL_CODES,
  REFUSAL_SOURCES,
  type RefusalCode,
  type RefusalRecord,
  type RefusalSource,
} from '../backend/src/contract.ts'

export type RefusalCount = {
  total: number
  per_code: Partial<Record<RefusalCode, number>>
}

export const REFUSAL_LOG_DEFAULT = 'refusals.log'

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
const isRefusalCode = (value: unknown): value is RefusalCode => typeof value === 'string' && (REFUSAL_CODES as readonly string[]).includes(value)
const isRefusalSource = (value: unknown): value is RefusalSource => typeof value === 'string' && (REFUSAL_SOURCES as readonly string[]).includes(value)

function parseLine(line: string, lineNumber: number): RefusalRecord {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    throw new Error(`line ${lineNumber} is not JSON`)
  }
  if (!isObject(parsed)) throw new Error(`line ${lineNumber} is not an object`)
  const { at, code, http_status, request_id, actor, source } = parsed
  if (typeof at !== 'string') throw new Error(`line ${lineNumber} has no at`)
  if (!isRefusalCode(code)) throw new Error(`line ${lineNumber} has an unknown code`)
  if (typeof http_status !== 'number') throw new Error(`line ${lineNumber} has no http_status`)
  if (typeof actor !== 'string') throw new Error(`line ${lineNumber} has no actor`)
  if (!isRefusalSource(source)) throw new Error(`line ${lineNumber} has an unknown source`)
  if (request_id !== undefined && typeof request_id !== 'number') throw new Error(`line ${lineNumber} has a bad request_id`)
  return { at, code, http_status, request_id: request_id as number | undefined, actor, source }
}

/** Parse a §9 `refusals.log`: JSON Lines, one refusal object per non-empty line. */
export function parseRefusalsLog(text: string): RefusalRecord[] {
  const records: RefusalRecord[] = []
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]?.trim() ?? ''
    if (line === '') continue
    records.push(parseLine(line, index + 1))
  }
  return records
}

export function countRefusals(records: readonly RefusalRecord[]): RefusalCount {
  const per_code: RefusalCount['per_code'] = {}
  for (const record of records) per_code[record.code] = (per_code[record.code] ?? 0) + 1
  return { total: records.length, per_code }
}

export function countRefusalsFromFile(path: string): RefusalCount {
  return countRefusals(parseRefusalsLog(readFileSync(path, 'utf8')))
}

/** One line for the video: the total and each code that happened, in contract order. */
export function formatRefusalCount(count: RefusalCount): string {
  const parts = REFUSAL_CODES.filter((code) => (count.per_code[code] ?? 0) > 0).map((code) => `${code} ${count.per_code[code]}`)
  return `refusals: ${count.total} total (${parts.length === 0 ? 'none' : parts.join(', ')})`
}

function isMain(): boolean {
  const entry = process.argv[1]
  return entry !== undefined && import.meta.url === pathToFileURL(entry).href
}

if (isMain()) {
  const path = process.argv[2]?.trim() || process.env.AOH_REFUSALS_LOG?.trim() || REFUSAL_LOG_DEFAULT
  try {
    process.stdout.write(`${formatRefusalCount(countRefusalsFromFile(path))}\n`)
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'cannot read the log'
    process.stderr.write(`refusal-count: ${reason}\n`)
    process.exit(2)
  }
}
