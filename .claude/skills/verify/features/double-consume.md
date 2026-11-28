# Double consume (409 already_consumed)

A grant spends once. The second consume of the same approved terms answers `409 already_consumed` with the first `consumed_at`, and spends nothing.

## Trigger

`scripts/spender.ts consume <id>`, then `scripts/spender.ts consume <id> --again`.

## Screen

The spender prints `200 consumed`, then `409 already_consumed`. The card in the group edits to `[APPROVED, SPENT]` once, and the thread gets one SPENT line with the receipt. The repeat then posts one thread line `Spend refused: this approval was already used.`. Only the first refusal of each grant and code posts it; later repeats keep their 409 and their `refusals.log` line and post nothing. The lens shows L6 `SPEND BLOCKED.` with `#<id> approval was already used.` for 3 seconds, at most once per grant and code, and never over a decision result that is still on the lens.

## Evidence

- `evidence/grant-and-consume/spender-consume.txt` (the consume and the repeat, one `ALREADY_CONSUMED` refusal line).
- `evidence/grant-and-consume/receipts.jsonl` (the receipts of the run).
- Backend test: `backend/test/grant.test.ts`: `S5a-02 a repeat consume answers 409 already_consumed`
- Backend test: `backend/test/spentCard.test.ts`: `S5a-02 a repeat consume does not edit the card again`
- Backend test: `backend/test/spendRefusalThread.test.ts`: `second consume posts one already used line in the thread`
- Backend test: `backend/test/spendRefusalThread.test.ts`: `repeated refusals of one grant post only one line per code`
- App test: `app/test/screens.test.ts`: `lens shows spend blocked for 5 s after a refused consume`
- Backend test: `backend/test/spendRefusalThread.test.ts`: `spend blocked after a backward clock step shows at most 5 s`
- Replay line: `S5a-02` in `scripts/replay.ts`.

## How to check

- Approve a card with the spender waiting, run `consume`, then `consume --again`.
- Keep both outputs. The second must show spent false and the same `consumed_at`.
- Run `bash scripts/replay.sh` for the replay line.
