# /request to the card on the lens

A requester asks for a payment in the team group. The bot posts a card in the group, and the paired lens shows the same request in the queue.

## Trigger

The test teammate types `/request <amount> <currency> to <payee>: <reason>` in the test group (USDC or USD). The approver looks at the glasses.

- A bad format gets a `BAD_FORMAT` reply. Only the configured requester may request (`NOT_REQUESTER` otherwise).
- Over the per-request cap (10,000 USDC, USD 1.00): an `OVER_CAP` reply and no card.
- A second request while the app is open: the lens moves to the first card with `1 of 2` in the banner through the long poll, with no reload.

## Screen

Before: `0 pending.` After: the card with `7,800 USDC`, `Test Vendor A`, `Q4 hosting` and the queue line. The group shows the card with Hold and Ask why? buttons.

## Evidence

- `evidence/pair-and-request/lens-card.png` (the first live run).
- `evidence/lens-request-card.png`, then `evidence/lens-live-update.png` for the second request with no reload.
- `evidence/live/lens-card-12.png`.
- Backend test: `backend/test/intake.test.ts`: `S7-03 refusals: not a requester, over the cap, bad format; no card is created`

## How to check

- Needs a paired lens (`pairing.md`). Frame before: `0 pending.`
- The operator sends `/request 7,800 USDC to Test Vendor A: Q4 hosting` in the test group from the test teammate account.
- `backend.log`: `"event":"intake.created","request_id":1`, then `"event":"telegram.sent"` with the group chat id and the card's message id.
- Frame after (`sim.mjs shot`): the trust badge, `1 of 1   #1`, `7,800 USDC`, `Test Vendor A`, `Q4 hosting`.
- The first live run showed the requester's Telegram user id on the lens `From:` line, not the display name. Later frames show `Test requester`. Check the frame you take.
- A restart skips group messages more than 60 s older than the start, so a request sent while the backend was down is not read.
- If the lens shows `Cannot reach the backend.`, check `VITE_AOH_BACKEND_URL` and that the backend answers on `127.0.0.1:8787`.
