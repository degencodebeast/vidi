import type { CardService } from './card.ts'
import type { Config } from './config.ts'
import type { startHttp } from './http.ts'
import type { Pairing } from './pairing.ts'
import type { DecisionStore } from './store.ts'
import type { TransferChecks } from './transferNote.ts'

export type HttpOptions = Parameters<typeof startHttp>[0]

/** The server options that `main.ts` passes to `startHttp`, built from the loaded settings. */
export function serverOptions({
  config,
  store,
  pairing,
  cards,
  chatId,
  transferChecks,
}: {
  config: Config
  store: DecisionStore
  pairing?: Pairing
  cards?: CardService
  /** The group the agent hook posts its cards in. */
  chatId: () => number
  /** §9 TC83: only when the note route and its chain check are both on. */
  transferChecks?: TransferChecks
}): HttpOptions {
  return {
    store,
    ...(pairing === undefined ? {} : { pairing }),
    approvers: config.approverUserIds.map(String),
    ...(cards === undefined ? {} : { cards }),
    speech: { engine: config.speechEngine, whisper: { config: config.whisper } },
    // One silent speech call at start, so the first voice command is not a cold start (TC18).
    warmUp: true,
    port: config.port,
    host: config.host,
    // §9 TC72: the spender's transfer note runs only with a sound secret of its own (see the warning).
    ...(config.spenderSecret === null ? {} : { spender: { secret: config.spenderSecret } }),
    ...(transferChecks === undefined ? {} : { transferChecks }),
    // §6: the agent hook runs only when its shared secret is set; it posts cards like intake.
    ...(config.hookSecret === null
      ? {}
      : {
          hook: {
            secret: config.hookSecret,
            requesters: config.hookRequesters,
            capMinor: config.capMinor,
            chatId,
            ...(cards === undefined ? {} : { cards }),
          },
        }),
  }
}
