# Audit thread

Each decision leaves one plain-text line in the card's thread in the group: APPROVED, HELD, VOIDED, SPENT. A refused spend (already used, void after an edit, on hold) leaves one `Spend refused: ...` line per grant and code. The lines commit in the same step as the decision or the refusal. No line says "signed".

## Trigger

A decision on a card: lens tap, hold, amend, or consume. A refused consume or grant poll of a known request.

## Screen

The group thread under the card. The operator reads it; a screenshot, if kept, shows only the test group and test accounts. The lens shows the result screen with `Posted in the thread.`

## Evidence

- `evidence/live/lens-approved-12.png` (the audit line was message 21, sent before the card edit).
- `evidence/grant-and-consume/lens-approved-2.png` and `evidence/grant-and-consume/spender-consume.txt` (the APPROVED line, then the SPENT line).
- Backend test: `backend/test/auditThread.test.ts`: `S4-04 an approve commit posts one APPROVED audit line in the card thread`
- Backend test: `backend/test/auditThread.test.ts`: `S4-14 a consume posts one SPENT audit line with the grant and the receipt`
- Backend test: `backend/test/auditThread.test.ts`: `§11 no audit line says signed`
- Backend test: `backend/test/spendRefusalThread.test.ts`: `unknown grant refusal posts nothing`
- Backend test: `backend/test/spendRefusalThread.test.ts`: `consume answers and refusal log lines are unchanged`
- No Telegram Desktop screenshot of a thread is kept yet.

## How to check

- Make a decision and read `backend.log`: `"event":"telegram.sent"` for the audit line, then `"event":"telegram.edited"` for the card.
- Ask the operator to read the thread. Note the message ids in the evidence row.
