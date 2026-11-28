# Double consume (409 already_consumed)

A grant spends once. The second consume of the same approved terms answers `409 already_consumed` with the first `consumed_at`, and spends nothing.

## Trigger

`scripts/spender.ts consume <id>`, then `scripts/spender.ts consume <id> --again`.

## Screen

The spender prints `200 consumed`, then `409 already_consumed`. The card in the group edits to `[APPROVED, SPENT]` once, and the thread gets one SPENT line with the receipt.

## Evidence

- `evidence/grant-and-consume/spender-consume.txt` (the consume and the repeat, one `ALREADY_CONSUMED` refusal line).
- `evidence/grant-and-consume/receipts.jsonl` (the receipts of the run).
- Backend test: `backend/test/grant.test.ts`: `S5a-02 a repeat consume answers 409 already_consumed`
- Backend test: `backend/test/spentCard.test.ts`: `S5a-02 a repeat consume does not edit the card again`
- Replay line: `S5a-02` in `scripts/replay.ts`.

## How to check

- Approve a card with the spender waiting, run `consume`, then `consume --again`.
- Keep both outputs. The second must show spent false and the same `consumed_at`.
- Run `bash scripts/replay.sh` for the replay line.
