# Refusals

A refused action changes nothing and writes one line to `refusals.log` (JSON Lines: `at`, `code`, `http_status`, `actor`, source). The lens reads a refusal as no event. A count of refusals feeds the demo video.

## Trigger

Any refused call: a wrong pairing code, a stale hash, a second consume, a non-approver tap, an over-cap amend, a call with no token.

## Screen

The lens shows no refusal screen (a failed lens approve draws `Not approved. Try again.`). The refused card stays as it was, or the result screen of the real state. The bot replies in the thread for Telegram refusals, for example `NOT_APPROVER` or `STALE_TERMS`.

## Evidence

- `evidence/grant-and-consume/spender-consume.txt` (one `ALREADY_CONSUMED` line, source `consume`).
- `evidence/grant-and-consume/spender-voided.txt` (a `VOIDED_AFTER_EDIT` answer).
- Backend test: `backend/test/refusalCount.test.ts`: `§9 refusals.log: the count is grouped per code`
- Backend test: `backend/test/lensRoutes.test.ts`: `§9 NOT_PAIRED one call writes one refusals.log line`
- Replay: `bash scripts/replay.sh` prints one PASS line per refusal code the core produces.
- The count script: `scripts/refusal-count.ts`. No live count is kept in the repo yet.

## How to check

- Run `node scripts/refusal-count.ts <path to refusals.log>` after a live run. It prints one line with the total and each code.
- Run `bash scripts/replay.sh` and read the refusal PASS lines.
- The refusal screen for the lens (L6) is not drawn in this build; the lens reads it as no event.
