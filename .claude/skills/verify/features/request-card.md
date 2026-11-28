# /request to the card on the lens

A requester asks for a payment in the team group. The bot posts a card in the group, and the paired lens shows the same request in the queue.

## Sub-features

- Format: `/request <amount> <currency> to <payee>: <reason>`, USDC or USD. A bad format gets a `BAD_FORMAT` reply.
- Only the configured requester may request (`NOT_REQUESTER` otherwise).
- Over the per-request cap (10,000 USDC, USD 1.00): an `OVER_CAP` reply and no card.
- A second request while the app is open: the lens moves to `PENDING 1/2` through the long poll, with no reload.

## How to get to it (user POV)

The test teammate types the command in the test group. The approver looks at the glasses.

## Driving it with the simulator

- Needs a paired lens (`pairing.md`). Frame before: `0 pending.`
- The operator sends `/request 7,800 USDC to Test Vendor A: Q4 hosting` in the test group from the test teammate account.
- `backend.log`: `"event":"intake.created","request_id":1`, then `"event":"telegram.sent"` with the group chat id and the card's message id.
- Frame after (`sim.mjs shot`): `PENDING 1/1  #1`, `7,800 USDC`, `Test Vendor A`, `Q4 hosting`.

## Gotchas

- Open fault seen in the first live run: the lens `From:` line shows the requester's Telegram user id, not the display name (§10 asks for the display name). The card in the group shows the name. Until it is fixed, a lens image of a card shows the test account's user id.

- A restart skips group messages more than 60 s older than the start, so a request sent while the backend was down is not read.
- If the lens shows `Cannot reach the backend.`, check `VITE_AOH_BACKEND_URL` and that the backend answers on `127.0.0.1:8787`.
