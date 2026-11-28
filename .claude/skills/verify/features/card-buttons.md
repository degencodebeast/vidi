# Hold and Why on the Telegram card

The card in the group has two buttons, Hold and Why. Hold stops the request at once (no money moves; an amend reopens it). Why asks the requester for a reason, and their reply shows on the lens card. Approve has no Telegram path: only the paired lens approves.

## Sub-features

- Hold by the approver: the card edits to the held state, the lens shows the held screen, then the request leaves the queue.
- Why: the lens card shows `Waiting for <requester>.` until the requester replies to the card or to the bot's question.
- A tap by anyone who is not the approver gets a short refusal for that person only.

## How to get to it (user POV)

The approver taps Hold or Why under the card in the test group, or uses `/hold`.

## Driving it with the simulator

- Needs a paired lens and one pending card (`request-card.md`).
- The operator taps the button on the card in the test group.
- `backend.log`: `"event":"intake.outcome"` with `"kind":"card"`, then `"event":"telegram.edited"` for the card.
- Lens frame: the held screen, or the Why card state.

## Gotchas

- Not yet proved by a live run with this skill. Run it before trusting these steps.
