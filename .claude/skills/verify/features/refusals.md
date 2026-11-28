# Refusals

A refused action changes nothing and writes one line to `refusals.log` (JSON Lines: `at`, `code`, `http_status`, `actor`, source). The lens draws a refusal it received through the lens (L6). A count of refusals feeds the demo video.

## Trigger

Any refused call: a wrong pairing code, a stale hash, a second consume, a non-approver tap, an over-cap amend, a call with no token.

## Screen

The lens draws L6 for these codes: `OVER_CAP`, `NOT_APPROVER`, `ALREADY_DECIDED`, `STALE_TERMS`, `ALREADY_CONSUMED`, `VOIDED_AFTER_EDIT`, `HELD_AFTER_APPROVAL` and `APPROVE_BUSY` (banner at brightness 4, one body line at 3, 3 seconds like any result screen). Any other code draws nothing. A failed lens approve draws `#<id> not approved. Try again.`, and only while that request is still pending with no live grant. The backend sets the L6 event today only for a call on an existing request through the lens decision route, so the live codes are `NOT_APPROVER`, `ALREADY_DECIDED`, `STALE_TERMS` and `ALREADY_CONSUMED`; the lens has copy for the others, and the over-cap fields are not sent yet. A refused spend (`ALREADY_CONSUMED`, `VOIDED_AFTER_EDIT`, `HELD_AFTER_APPROVAL` from a consume or a grant poll of a known request) draws L6 `SPEND BLOCKED.` with one body per code, for 3 seconds, at most once per grant and code, never over a decision result still on the lens. The refused card stays as it was, or the result screen of the real state. The bot replies in the thread for Telegram refusals, for example `NOT_APPROVER` or `STALE_TERMS`.

## Evidence

- `evidence/grant-and-consume/spender-consume.txt` (one `ALREADY_CONSUMED` line, source `consume`).
- `evidence/grant-and-consume/spender-voided.txt` (a `VOIDED_AFTER_EDIT` answer).
- App test: `app/test/resultScreens.test.ts`: `L6 STALE_TERMS: the terms changed, and the new terms are shown` (one test per code, named `L6 <CODE> ...`, and `L6 the real backend: a stale lens approve draws the terms-changed screen`)
- Backend test: `backend/test/refusalCount.test.ts`: `§9 refusals.log: the count is grouped per code`
- Backend test: `backend/test/lensRoutes.test.ts`: `§9 NOT_PAIRED one call writes one refusals.log line`
- Replay: `bash scripts/replay.sh` prints one PASS line per refusal code the core produces.
- The count script: `scripts/refusal-count.ts`. No live count is kept in the repo yet.

## How to check

- Run `node scripts/refusal-count.ts <path to refusals.log>` after a live run. It prints one line with the total and each code.
- Run `bash scripts/replay.sh` and read the refusal PASS lines.
- The lens screen for a refusal (L6) is checked by the app tests above, not by a live run yet.
