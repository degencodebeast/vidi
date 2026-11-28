# Backend to spender

The boundary between the backend and the stand-in spender: `GET /api/requests/:id/grant` (check) and `POST /api/requests/:id/consume`. The spender holds no funds. It proves that spending needs a live approval for the exact terms.

## Trigger

`scripts/spender.ts grant <id>` (waits while the answer is `202 pending`), `consume <id>`, and `consume <id> --again`. The spender writes its receipts to a file under `evidence/` when run in step mode.

## Screen

The spender output: `waiting for approval #<id>`, `200 granted`, `200 consumed`, `409 already_consumed`, `409 voided_after_edit`, `409 held_after_approval`. The group card edits to `[APPROVED, SPENT]` after a consume.

## Evidence

- `evidence/grant-and-consume/spender-grant.txt` (waiting, then `200 granted`).
- `evidence/grant-and-consume/spender-consume.txt` (consume, then `409 already_consumed`).
- `evidence/grant-and-consume/spender-voided.txt` (`409 voided_after_edit`).
- `evidence/grant-and-consume/receipts.jsonl` (the receipts of the run).
- Backend test: `backend/test/spender.test.ts`: `S5-03 a held request gives a held receipt and consume has no grant to use`
- Backend test: `backend/test/grant.test.ts`: `S5-06 a consumed hash answers 409 already_consumed with its consumed_at`
- Replay: `bash scripts/replay.sh`, one PASS line per grant and consume row.

## How to check

- Start the spender before the tap: `grant` must print waiting lines, then one receipt after the tap.
- Run `consume`, then `consume --again`. Compare with `double-consume.md`.
- Run `bash scripts/replay.sh`: it ends with `PASS (1 not checked by replay)`.
