# Hold after approval (409 held_after_approval)

The approver holds a request after approving it and before the spender consumes the grant. The grant is revoked. The spender's consume answers `409 held_after_approval` and nothing is spent.

## Trigger

Approve on the lens, then Hold (group card, `/hold`, the lens menu, or voice) before `spender consume`. Then run `scripts/spender.ts consume <id>`.

## Screen

The card edits to held before spend. The lens shows L4a: `HELD BEFORE SPEND <time>`, then `The approval is withdrawn.` and `The spender gets no grant.` The spender prints `409 held_after_approval`, spent false. The thread gets one line `Spend refused: the request is on hold.`. Only the first refusal of each grant and code posts it; later repeats keep their 409 and their `refusals.log` line and post nothing. The lens shows L6 `SPEND BLOCKED.` with `#<id> is on hold.` for 3 seconds, at most once per grant and code, and never over a decision result that is still on the lens.

## Evidence

- None yet from a live run. `evidence/grant-and-consume/` holds the consume and void runs, not this one.
- Backend test: `backend/test/decision.test.ts`: `S4-20 a hold after approval revokes the grant and consume answers held_after_approval`
- Backend test: `backend/test/grant.test.ts`: `S5a-06 approve, window ends, hold, consume answers 409 held_after_approval and keeps the grant unconsumed`
- App test: `app/test/resultScreens.test.ts`: `L4a held before spend: the request, the withdrawal and the spender line`
- Backend test: `backend/test/spendRefusalThread.test.ts`: `consume while held posts one hold line`
- Backend test: `backend/test/spendRefusalThread.test.ts`: `spend blocked never replaces a live decision result`
- Replay line: `S5a-06` in `scripts/replay.ts`, printed by `bash scripts/replay.sh`.

## How to check

- Run `bash scripts/replay.sh` and look for the `S5a-06` PASS line.
- For a live run: approve on the lens, Hold on the group card, then `consume`. Keep the spender output as a file under `evidence/`, and add a row to `evidence/README.md`.
