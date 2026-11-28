# Telegram card with Hold and Why only

The card in the group has two buttons, Hold and Why. Hold stops the request at once (no money moves; an amend reopens it). Why asks the requester for a reason. Approve has no Telegram path: only the paired lens approves.

## Trigger

The approver taps Hold or Ask why? under the card in the test group, or sends `/hold <id> <reason>`. A tap by anyone who is not the approver gets a short refusal in the thread.

## Screen

The card edits to the held state. The lens shows the held screen, then the request leaves the queue. The button row per state: pending, changed and approved show Hold payment and Ask why?; held shows Ask why? only.

## Evidence

- `evidence/live/lens-card-13.png`, then `evidence/live/lens-after-hold-13.png` (a hold from the group card).
- `evidence/live/lens-card-hold-check.png`, then `evidence/live/lens-held-card-hold.png` (the held screen after a card hold).
- Backend test: `backend/test/card.test.ts`: `§12 W2 the card has only Hold and Why buttons, in h:<id>:<version> and w:<id>:<version> form`
- Backend test: `backend/test/cardButtonsPerState.test.ts`: `§10 pending card shows Hold payment, Ask why? and the test-data line`
- Backend test: `backend/test/card.test.ts`: `S4-26 a Why button from someone who is not the approver is refused with a thread reply`

## How to check

- Needs a paired lens and one pending card (`request-card.md`).
- The operator taps the button on the card in the test group.
- `backend.log`: `"event":"intake.outcome"` with `"kind":"card"`, then `"event":"telegram.edited"` for the card.
- Lens frame: the held screen. The held screen lasts about 3 seconds; take frames with `sim.mjs take`, not a single late shot.
