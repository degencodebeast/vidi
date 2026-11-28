# 3-card queue in layout B with trust badges

The lens shows one card at a time with four fixed containers (layout B). A swipe moves through the queue. The banner is a trust badge: `KNOWN PAYEE, last <amount>` or `NEW PAYEE !`, with the share of the per-request cap.

## Trigger

Three requests are pending. The approver swipes (simulator `down` or `up`). An agent card (`AGENT REQUEST`) can sit in the same queue.

## Screen

- Card 1 of 3: `KNOWN PAYEE, last 2,400`, `78% of cap`, `1 of 3   #12`, the terms, the help line.
- After one swipe down: `NEW PAYEE !`, `22% of cap`, `2 of 3   #13`.
- After a second: `AGENT REQUEST`, `3 of 3   #15`.

## Evidence

- `evidence/lens-queue/l1-1of3-before-swipe.png`, then `evidence/lens-queue/l1-after-swipe-down.png`, then `evidence/lens-queue/l1a-agent-3of3.png` (stand-in data).
- `evidence/live/lens-card-12.png` (live, known payee) and `evidence/live/lens-card-13.png` (live, new payee).
- App test: `app/test/screens.test.ts`: `L1 pending (human): the banner follows the lens index through the queue`
- App test: `app/test/screens.test.ts`: `L1a pending (agent): AGENT REQUEST banner and the ask in the body`
- Backend test: `backend/test/badges.test.ts`: `§10 cap_share_pct: round(100 * amount_minor / cap_minor) for the request currency`
- A live three-card queue is not proved yet; the frames above come from a stand-in serving made-up test data.

## How to check

- Seed the known payee with `scripts/seed-known-payee.ts` (labelled test data), then send three `/request` messages from the test teammate.
- Take a frame, send `sim.mjs input down`, take a frame, repeat. Each frame must show the next `n of 3`.
- Run `node --test 'app/test/**/*.test.ts'`.
