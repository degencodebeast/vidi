# Approve by tap or voice, the cancel window, cancel by swipe

Only the paired lens approves. A tap approves the card drawn, with its terms hash. The spec also names a 2-second cancel window and cancel by swipe, and voice approve.

## Trigger

- Tap: simulator `click` on a card screen.
- Voice: the clip "approve" played into the glasses mic.
- Cancel by swipe: a swipe while an approve window runs.

## Screen

- Tap: `APPROVED <time>`, the terms, `Posted in the thread. <n> pending.`, then `0 pending.` and `Last: #<id> approved <time>.`
- Voice approve: no change. The status line stays empty, because a heard "none" is not drawn. The card stays.
- Cancel by swipe: not built. A swipe only moves through the queue.

## Evidence

- Tap: `evidence/lens-tap/l1-before-tap.png`, then `evidence/lens-tap/l3-after-tap.png` (stand-in).
- Tap, live: `evidence/live/lens-card-12.png`, then `evidence/live/lens-approved-12.png`.
- Tap, live, with the spender waiting: `evidence/grant-and-consume/lens-card-2.png`, then `evidence/grant-and-consume/lens-approved-2.png`, with `evidence/grant-and-consume/spender-grant.txt`.
- Voice approve decides nothing: `evidence/voice/lens-before-approve.png`, then `evidence/voice/lens-after-approve.png` (byte-equal frames).
- Only the lens approve creates a grant: `backend/test/grantOrigin.test.ts`: `no route except the lens approve creates a grant` (every other write route runs first and the grants table stays empty).
- Cancel window and cancel by swipe: none yet. The lens sends no cancel and the approve commits at once.
- App test: `app/test/input.test.ts`: `S4-03 one tap sends one approve call with the device token, no window and no cancel`
- App test: `app/test/input.test.ts`: `S4-05 the lens has no cancel path: a swipe only moves through the cards (window is always null)`
- Backend test: `backend/test/voiceRoute.test.ts`: `TC29 a voice approve sets heard with action none and decides nothing`
- Backend test: `backend/test/decision.test.ts`: `S4-32 a cancel outside the window is a no-op`

## How to check

- Paired lens, one pending card. Frame before, then `sim.mjs input click --owner ...`, then frames every 40 ms (the result screen lasts about 3 seconds).
- Side effects: the audit line in the thread (`audit-thread.md`), the card edit, and a grant that `scripts/spender.ts grant <id>` receives.
- A voice "approve" must leave the card unchanged and write no grant.
- Do not claim a cancel window until a frame shows one.
