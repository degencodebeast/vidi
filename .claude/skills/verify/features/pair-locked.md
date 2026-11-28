# PAIR_LOCKED

After the first device pairs, every later pairing attempt is refused with `403 PAIR_LOCKED`. The first device keeps its token. The paired lens shows the L9 alert for 3 seconds.

## Trigger

A second device or a second `/pair` after a successful pairing. In the simulator: restart it with a fresh local storage, or call the pairing page with a new code. Both paths set `last_event` `pair_locked {at_display}` on the paired lens. A wrong code before pairing and a `/pair` from someone who is not the approver set no alert.

## Screen

The phone page reads `A device is already paired. Pairing is locked.` A `/pair` in Telegram gets the reply `Refused: pairing is locked. A device is already paired.` The first lens stays paired and shows L9 for 3 seconds:

```
! PAIRING REFUSED !
Someone tried to pair a second device.
This lens stays the paired one.
```

The design pack's third line, "Nothing was approved.", is left out, so the alert never contradicts a real approve.

The alert shows no time (`at_display` is carried, not drawn), no pairing code and no device token. No Telegram alert goes to the group or the approver; this build has the lens alert only. The 3 seconds run on the server clock, so a `/pair` that Telegram delivers late still shows the full 3 seconds. A new `/pair` code lives ten minutes from the time the server receives the `/pair`, the same clock the pairing page checks. If the server clock steps back, the alert still shows for at most 3 seconds.

Two rules stop a pair attempt from hiding the lens (the pairing page needs no login):

- For 30 seconds after a result of another kind (approved, held, refused, approve failed) is set, an attempt shows no alert, even after that result leaves the lens at 3 seconds. A SPEND BLOCKED alert is not a decision result and starts no quiet time; when it replaced a result, the quiet time still runs from that result. A refused spend that meets a live pairing alert leaves L9 on the lens; its thread line still posts, and that grant and code get no later SPEND BLOCKED. After a real approve the lens keeps L3, also when the lens lost the approve answer and reads the view again. These two rules apply to the pairing alert only.
- The lens shows at most one alert in 30 seconds, counted from the stored time of the last alert. A later attempt in that time shows no alert, so the card comes back after 3 seconds. Wrong codes every 2.5 seconds hide a pending card for at most 5 seconds in 30.

An attempt that shows no alert still gets `403 PAIR_LOCKED` and its `refusals.log` line.

Known limit (README Known limits): these quiet times run on the server clock. If that clock jumps, or the backend is out of reach for more than 30 seconds, the alert can show for up to 6 seconds or soon after a decision.

## Evidence

- None yet from a live run.
- Backend test: `backend/test/pairing.test.ts`: `§9 PAIR_LOCKED: a second device gets 403 PAIR_LOCKED and the first token stays valid`
- Backend test: `backend/test/pairing.test.ts`: `§9 PAIR_LOCKED: /pair after the first success is refused with PAIR_LOCKED`
- Backend test: `backend/test/pairing.test.ts`: `§8 pair_locked: a second POST /api/pair keeps 403 PAIR_LOCKED and sets last_event pair_locked on the paired lens`
- Backend test: `backend/test/pairing.test.ts`: `§8 pair_locked: a later /pair in Telegram sets last_event pair_locked and keeps the one refusal reply`
- Backend test: `backend/test/pairing.test.ts`: `§8 pair_locked: the lens alert carries no pairing code and no device token`
- Backend test: `backend/test/pairing.test.ts`: `§8 pair_locked: the alert clears 3 seconds after it is set`
- Backend test: `backend/test/pairing.test.ts`: `§8 pair_locked from a /pair delivered 4 s late still shows for 3 s at server time`
- Backend test: `backend/test/pairing.test.ts`: `§8 pair_locked does not replace a live held result`
- Backend test: `backend/test/pairing.test.ts`: `§8 pair_locked does not replace a live approved result`
- Backend test: `backend/test/pairing.test.ts`: `§8 pair_locked after a lens approve keeps L3 (TC58: never 'Nothing was approved.' after a real approve)`
- Backend test: `backend/test/pairing.test.ts`: `§8 pair_locked does not replace a live approve_failed result`
- Backend test: `backend/test/pairing.test.ts`: `§8 pair_locked wrong pair codes every 2.5 s hide a pending card at most 5 s in 30 s`
- Backend test: `backend/test/pairing.test.ts`: `§8 pair_alert_at column is added to an older database file and its pairing row stays`
- Backend test: `backend/test/pairing.test.ts`: `§8 pair_locked within 30 s after a lens approve shows no alert (TC58)`
- Backend test: `backend/test/pairing.test.ts`: `§8 pair_locked after an approve never hides a pending card more than 5 s in 30 s`
- Backend test: `backend/test/pairing.test.ts`: `§8 pair_locked after a backward clock step shows at most 3 s`
- Backend test: `backend/test/pairing.test.ts`: `§8 a /pair code lives ten minutes from server receipt`
- Backend test: `backend/test/pairing.test.ts`: `§8 pair_locked after an approve whose answer was lost shows no L9 (TC58)`
- Backend test: `backend/test/pairing.test.ts`: `§8 pair_locked repeated attempts show at most one alert per 30 s and the card returns`
- Backend test: `backend/test/spendRefusalThread.test.ts`: `a spend refusal does not hold back the pairing alert`
- Backend test: `backend/test/spendRefusalThread.test.ts`: `spend refusal does not replace a live pairing alert`
- Backend test: `backend/test/pairing.test.ts`: `§8 pair_locked: a wrong code before pairing and a /pair from a non-approver set no lens alert`
- Lens test: `app/test/resultScreens.test.ts`: `L9 pair_locked: the lens draws the pairing alert with the design pack copy and no time`
- Lens test: `app/test/resultScreens.test.ts`: `L9 pair_locked: an alert with a wrong field is a malformed answer`
- Lens test: `app/test/resultScreens.test.ts`: `L9 never says 'Nothing was approved.'`
- Lens test: `app/test/lensLoop.test.ts`: `lens after an unknown approve never draws L9 as the next screen`
- Replay line: `§9-PAIR_LOCKED` in `scripts/replay.ts`.

## How to check

- Run `bash scripts/replay.sh` and look for the `§9-PAIR_LOCKED` PASS line.
- For a live run: pair once (`pairing.md`), then try again with a second code. Expect one `PAIR_LOCKED` line in `refusals.log` with source `pair`, and L9 on the paired lens for 3 seconds.
