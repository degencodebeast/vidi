import { drawnTarget, sendDecision, type DecisionAction, type Target } from './input.ts'
import { CANNOT_REACH_TEXT, UNKNOWN_APPROVE_TEXT, lensViewFrom, type LensAnswer, type LensState } from './lensCopy.ts'
import { screenFor, type Screen } from './screens.ts'

/** A read with no answer and no error by then is given up and a fresh one starts (the backend holds a long poll up to 20 s). */
export const WATCHDOG_MS = 25_000
const RETRY_MS = 2_000

export type LensDeps = {
  backend: string
  fetchFn: typeof fetch
  /** Settles after `ms`. Used for the read limit, the retry and the decision limit. Must not depend on one timer alone. */
  wait: (ms: number) => Promise<void>
  /** Called after every change of what the lens draws. */
  draw: () => void
  /** Called when a read answers `paired: false`. */
  onUnpaired?: () => void
}

type Read = { kind: 'answer'; answer: LensAnswer } | { kind: 'failed' } | { kind: 'timeout' } | { kind: 'restarted' }

const NONE = { text: '', color: 0 }

const NEVER = new Promise<never>(() => {})

/**
 * A wait that settles when one of several independent timers fires. A timer that throws or rejects is out;
 * the others still count. It rejects only when every timer failed.
 */
export function raceWait(...timers: Array<(ms: number) => Promise<void>>): (ms: number) => Promise<void> {
  return ms =>
    new Promise<void>((resolve, reject) => {
      let failed = 0
      for (const timer of timers) {
        Promise.resolve()
          .then(() => timer(ms))
          .then(resolve, () => {
            failed++
            if (failed === timers.length) reject(new Error('every timer failed'))
          })
      }
    })
}

/** A wait that a broken timer cannot turn into an error: if it fails, the wait never ends and the other end of the race decides. */
const safeWait = (wait: (ms: number) => Promise<void>, ms: number): Promise<void> => Promise.resolve().then(() => wait(ms)).catch(() => NEVER)

/**
 * The lens side of `GET /api/lens` and the decision call. One read at a time; each read has a limit that is a
 * race with `wait`, so a fetch or a `json()` that never settles cannot stop the loop.
 */
export class Lens {
  readonly #deps: LensDeps
  #state: LensState | null = null
  #running = true
  #read: AbortController | null = null
  #restarted: AbortController | null = null
  /** TC58: an approve got no answer. Cleared by the next read answer, whatever it is. */
  #unknown = false
  /** Approve calls not yet answered. While one is open, a failed read must not say "Nothing was decided.". */
  #approving = 0
  /** A read failed while an approve was open: the lens says it cannot reach the backend and nothing more. */
  #unreachable = false

  constructor(deps: LensDeps) {
    this.#deps = deps
  }

  /** The state to draw, or `null` before the first read. While an approve is open and unknown, the lens has nothing to act on. */
  state(): LensState | null {
    return this.#unknown || this.#unreachable ? { kind: 'down' } : this.#state
  }

  /** The screen and the card a gesture acts on. While an approve is unknown no card is drawn, so a tap sends nothing. */
  screen(index: number): { screen: Screen; target: Target | null } {
    if (this.#unknown) return { screen: { banner: NONE, body: { text: UNKNOWN_APPROVE_TEXT, color: 4 }, status: NONE, help: NONE }, target: null }
    if (this.#unreachable) return { screen: { banner: NONE, body: { text: CANNOT_REACH_TEXT, color: 4 }, status: NONE, help: NONE }, target: null }
    if (this.#state === null) return { screen: { banner: NONE, body: NONE, status: NONE, help: NONE }, target: null }
    return { screen: screenFor(this.#state, index), target: drawnTarget(this.#state, index) }
  }

  stop(): void {
    this.#running = false
  }

  /** Ends the read in flight, so a new pairing shows on the lens at once. */
  restart(): void {
    const read = this.#read
    if (read === null) return
    this.#restarted = read
    read.abort()
  }

  /** Never ends while the lens runs: an error in one round is logged and the next round starts. */
  async follow(): Promise<void> {
    let version = ''
    while (this.#running) {
      try {
        version = await this.#round(version)
      } catch (error) {
        version = ''
        console.error(`[lens] read loop error: ${error instanceof Error ? error.message : String(error)}`)
        await safeWait(this.#deps.wait, RETRY_MS).catch(() => {})
      }
    }
  }

  /** One read and what follows it. Returns the version to ask after. */
  async #round(after: string): Promise<string> {
    const own = new AbortController()
    this.#read = own
    const read = await this.#once(after, own)
    if (!this.#running) return after
    if (read.kind === 'answer') {
      this.#accept(read.answer)
      if (read.answer.kind === 'unpaired') this.#deps.onUnpaired?.()
      return read.answer.kind === 'unpaired' ? read.answer.version : read.answer.view.version
    }
    // A new pairing, or an unknown approve, ends the read on purpose; that is not a lost backend.
    if (read.kind === 'restarted') return ''
    this.#lost()
    // A read the limit ended starts again at once; an error waits first.
    if (read.kind === 'failed') await safeWait(this.#deps.wait, RETRY_MS).catch(() => {})
    return ''
  }

  /**
   * One decision call for the card drawn at the gesture. An approve with no clear answer (the 10 s limit, a
   * network error, a 5xx) shows the TC58 lines and starts a fresh read. It never sends a second approve.
   */
  async decide(action: DecisionAction, target: Target): Promise<void> {
    if (action === 'approve') this.#approving++
    let outcome: Awaited<ReturnType<typeof sendDecision>>
    try {
      outcome = await sendDecision({ backend: this.#deps.backend, fetchFn: this.#deps.fetchFn, wait: this.#deps.wait, action, target })
    } finally {
      if (action === 'approve') this.#approving--
    }
    if (action !== 'approve' || !(outcome === 'failed' || outcome === 0 || (typeof outcome === 'number' && outcome >= 500))) return
    this.#unknown = true
    this.#deps.draw()
    this.restart()
  }

  async #once(after: string, own: AbortController): Promise<Read> {
    const work = (async (): Promise<Read> => {
      try {
        const response = await this.#deps.fetchFn(`${this.#deps.backend}/api/lens?after=${encodeURIComponent(after)}`, { signal: own.signal })
        const answer = lensViewFrom(await response.json())
        return response.ok && answer !== null ? { kind: 'answer', answer } : { kind: 'failed' }
      } catch {
        return { kind: 'failed' }
      }
    })()
    const ended = new Promise<Read>(resolve => own.signal.addEventListener('abort', () => resolve({ kind: 'failed' }), { once: true }))
    const limit = safeWait(this.#deps.wait, WATCHDOG_MS).then((): Read => ({ kind: 'timeout' }))
    const read = await Promise.race([work, ended, limit])
    // A late answer of this read is never drawn; aborting also frees the connection if the fetch honours it.
    own.abort()
    if (this.#restarted === own) {
      this.#restarted = null
      return { kind: 'restarted' }
    }
    return read
  }

  #accept(answer: LensAnswer): void {
    this.#state = answer
    this.#unknown = false
    this.#unreachable = false
    this.#deps.draw()
  }

  /** A lost read. An unknown approve keeps its lines (L11 would say "Nothing was decided."). */
  #lost(): void {
    if (this.#unknown) return
    if (this.#approving > 0) {
      this.#unreachable = true
      this.#deps.draw()
      return
    }
    this.#state = { kind: 'down' }
    this.#deps.draw()
  }
}
