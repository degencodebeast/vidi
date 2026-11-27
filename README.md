# Approve-or-hold

Team spend requests arrive in a Telegram group. One approver clears them on the Even Realities G2 glasses. An approval is bound to the exact amount, currency, payee and reason; any change after approval voids it.

Status: walking skeleton. A `/request` in the test group becomes a request card in the group and a card on the G2 lens in the simulator. Test data only. No real payments.

Tested in the simulator only (Even Hub simulator 0.9.5, SDK 0.0.16). Not tested on G2 hardware or with the Even app in the background.

## Run (simulator)

1. `npm install` here and in `app/`.
2. Put the bot settings in `.env` here (see `.env.example`). Never commit it.
3. `npm run backend`
4. In `app/`: `npm run dev`, then `npm run simulate`.
5. From the requester account, post in the test group: `/request 7,800 USDC to Test Vendor A: Q4 hosting`

## Known limits

- The lens follows the backend with a long poll (`fetch`), not a window timer. SDK 0.0.16 replaces window timers with shadow timers, which the host must tick, and the simulator does not tick them. Shadow timers exist so timers keep running while the Even app is in the background. How a phone treats a held 20-second `fetch` with the Even app in the background is not tested.

## What existed before Nov 23

- `app/` started as a copy of the builder's minimal Even Hub template (from an earlier G2 prototype), upgraded to SDK 0.0.16.
- Demo takes use the builder's earlier recording scripts (disclosed in the video credits).
