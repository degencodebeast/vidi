# PAIR_LOCKED

After the first device pairs, every later pairing attempt is refused with `403 PAIR_LOCKED`. The first device keeps its token.

## Trigger

A second device or a second `/pair` after a successful pairing. In the simulator: restart it with a fresh local storage, or call the pairing page with a new code.

## Screen

The phone page reads `A device is already paired. Pairing is locked.` The first lens stays paired.

## Evidence

- None yet from a live run.
- Backend test: `backend/test/pairing.test.ts`: `§9 PAIR_LOCKED: a second device gets 403 PAIR_LOCKED and the first token stays valid`
- Backend test: `backend/test/pairing.test.ts`: `§9 PAIR_LOCKED: /pair after the first success is refused with PAIR_LOCKED`
- Replay line: `§9-PAIR_LOCKED` in `scripts/replay.ts`.

## How to check

- Run `bash scripts/replay.sh` and look for the `§9-PAIR_LOCKED` PASS line.
- For a live run: pair once (`pairing.md`), then try again with a second code. Expect one `PAIR_LOCKED` line in `refusals.log` with source `pair`.
