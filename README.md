# GlanceGate

A spend gate you clear in one glance.

Team spend requests arrive in a Telegram group. One approver clears them on the Even Realities G2 glasses. An approval is bound to the exact amount, currency, payee and reason; any change after approval voids it.

Status: walking skeleton. A `/request` in the test group becomes a request card in the group and a card on the G2 lens in the simulator. Test data only. No real payments.

Tested in the simulator only (Even Hub simulator 0.9.5, SDK 0.0.16). Not tested on G2 hardware or with the Even app in the background.

## Run (simulator)

1. `npm install` here and in `app/`.
2. Put the bot settings in `.env` here (see `.env.example`). Never commit it.
3. `npm run backend`
4. In `app/`: `npm run dev`, then `npm run simulate`.
5. From the requester account, post in the test group: `/request 7,800 USDC to Test Vendor A: Q4 hosting`
6. The card has two buttons: Hold and Ask why?. Ask why? posts a reply request in the card thread; the requester answers by replying to it.

## Known limits

- The lens follows the backend with a long poll (`fetch`), not a window timer. SDK 0.0.16 replaces window timers with shadow timers, which the host must tick, and the simulator does not tick them. Shadow timers exist so timers keep running while the Even app is in the background. How a phone treats a held 20-second `fetch` with the Even app in the background is not tested.
- The payee and reason text rule still accepts some rare invisible or stacking characters: accent marks stacked on one letter, a few rare joining letters that attach to the next character, hidden variation marks after Chinese or Japanese characters, hidden tag characters, and the object replacement character U+FFFC.
- NOT CHECKED HERE: strict time order across a Telegram line (no test covers this; see README Known limits)

## Future work

- Voice approve and a short cancel window after an approve are planned. They are not in this build: an approve on the lens commits at once.

## Prior work and outside material

- Prior work: app/ started as a copy of Even Realities' minimal Even Hub template (the official starter), upgraded to SDK 0.0.16. The video tools come from outside this repo: video-studio, from my earlier NEAR hackathon project, and world-view-proto (take.mjs, render.mjs, server.mjs), which I built on Nov 24, during the contest.
- All lens footage in the video is new, from this app.
- Street footage in the video opening: Pexels video 3874684, used under the Pexels License (https://www.pexels.com/license/). The clip is not in this repository.
