# Void after amend (409 voided_after_edit)

The requester amends an approved request with `/amend`. Any change voids the approval. The old grant fails with `409 voided_after_edit`, and the approver must decide again on the new terms.

## Trigger

`/amend <id> <amount>` (or `payee=`, `reason=`) from the test teammate after the approver approved. Then `spender grant <id>` with the old terms.

## Screen

The lens shows L5: `! APPROVAL VOID !`, the old and new amount with the delta, the payee and reason, `Old approval is void. Decide again.` The group thread gets a VOIDED line.

## Evidence

- `evidence/grant-and-consume/lens-card-3.png`, then `evidence/grant-and-consume/lens-approved-3.png`, then `evidence/grant-and-consume/lens-voided.png`.
- `evidence/grant-and-consume/spender-voided.txt` (`409 voided_after_edit`, spent false).
- `evidence/grant-and-consume/lens-stale-after-restart.png` and `evidence/grant-and-consume/lens-unreachable-at-tap-3.png` record two open faults seen in that run.
- Backend test: `backend/test/grant.test.ts`: `S5-04 an approval voided by an amend answers 409 voided_after_edit`
- Backend test: `backend/test/voidedLine.test.ts`: `S4-17 an amend that voids posts one VOIDED thread line`
- App test: `app/test/resultScreens.test.ts`: `L5 void: the old and new amount, the delta, the payee and reason, the void line`
- Replay line: `S5a-03` in `scripts/replay.ts`.

## How to check

- Approve a card, send `/amend`, then take a lens frame and run `spender grant <id>` with the old terms.
- The `spender-voided.txt` shape is the proof: `409 voided_after_edit`, `voided_at` set, state `pending`.
- Check the `refusals.log` line for `VOIDED_AFTER_EDIT` (`refusals.md`).
