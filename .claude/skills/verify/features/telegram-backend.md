# Telegram to backend

The boundary between the Telegram chat and the backend: updates in (`getUpdates` long poll), messages and card edits out. A person types in Telegram; the backend reads it and answers.

## Trigger

The operator types `/request`, `/hold`, `/amend`, `/pair`, or taps a card button in the test group or the private chat. An agent never sends a Telegram message.

## Screen

The card in the group (Hold and Ask why? buttons, then the edited state), thread lines, and bot replies. The lens follows the backend state.

## Evidence

- `evidence/pair-and-request/lens-card.png` (a real `/request` read by the backend, card sent, lens updated).
- `evidence/live/lens-after-hold-13.png` and `evidence/live/lens-held-card-hold.png` (a real card tap read by the backend).
- Backend test: `backend/test/intake.test.ts`: `S7-06 a duplicate update_id is dropped and stays dropped across a restart within the stale window`
- Backend test: `backend/test/card.test.ts`: `S4-13 /hold <id> <reason> from the approver holds the card and replies in the thread`
- Backend test: `backend/test/amend.test.ts`: `S7-04 /amend changes the amount, the payee and the reason, and a bad form gets BAD_FORMAT`
- Backend test: `backend/test/outbox.test.ts`

## How to check

- Run Launch and Doctor first: `backend.log` must have no `"event":"telegram.fatal"` and no run of `"event":"telegram.retry"`.
- The operator types one command per scene. Read `backend.log` for `intake.created`, `telegram.sent` and `telegram.edited`.
- The live `edited_message` check for `/amend` waits for the operator. No live frame of it is kept yet.
- Run `node --test 'backend/test/**/*.test.ts'` for the fake Telegram port.
