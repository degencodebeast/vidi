# Why and the teammate reply

The approver asks why from the card button, `/why`, or the lens menu (`Ask why?`). The bot asks the requester in the thread. The requester's first reply shows on the lens card.

## Trigger

Tap Ask why? on the group card, or open the lens menu (long press) and choose Ask why?. The test teammate replies to the card or to the bot's question.

## Screen

Before a reply: `#<id> Why? asked in the thread.` and `Waiting for <requester>.` After: `Reply: "<text>"` over up to 3 lens lines of 44 characters; the stored reply keeps 120 characters at most, and a longer one ends in `..."`. The request state does not change.

## Evidence

- `evidence/live/lens-card-14.png`, then `evidence/live/lens-why-14.png`, then `evidence/live/lens-why-reply-14.png`.
- `evidence/lens-held-and-why/l7-why.png` (stand-in).
- App test: `app/test/resultScreens.test.ts`: `L7 why: the teammate reply, with the request number`
- Backend test: `backend/test/why.test.ts`: `S4-30 a card Why button posts Why? asked from the card in the card thread and sets why_asked`
- Backend test: `backend/test/why.test.ts`: `§10 teammate_reply only the first reply after the Why? is kept`

## How to check

- Paired lens, one pending card. The operator taps Ask why?, then types the reply as the test teammate.
- Frames: the waiting state, then the reply. `backend.log` shows the outcome `teammate_reply`.
- The reply must come from the original requester, after the Why?. Any other reply is not kept.
