# GlanceGate

A spend gate you clear in one glance.

Team spend requests arrive in a Telegram group. One approver clears them on the Even Realities G2 glasses. An approval is bound to the exact amount, currency, payee and reason; any change after approval voids it.

Status: walking skeleton. A `/request` in the test group becomes a request card in the group and a card on the G2 lens in the simulator. Test data only. No real payments.

Tested in the simulator only (Even Hub simulator 0.9.5, SDK 0.0.16). Not tested on G2 hardware or with the Even app in the background.

## How it works

- With `--arc`, after a `200` consume and only then, the spender sends the granted amount as one test USDC transfer on Arc Testnet: `node scripts/spender.ts consume <id> --arc --terms "<terms>"`.
- When the send returns a tx hash, the spender reports it to the backend (`POST /api/requests/:id/transfer-note`, signed with its own secret `GG_SPENDER_SECRET`). The backend posts one card-thread line reported by the spender, with the explorer link and no amount. The backend does not check the chain.

## Proof

Each claim, what runs, and the files that show it. `JUDGE.md` has the full path to check them. `evidence/README.md` says what each file shows. Test data only.

| Claim | What runs | Proof file |
| --- | --- | --- |
| Only the paired lens can approve | `bash scripts/replay.sh`, rows S4-03 and §9-NOT_PAIRED | `evidence/lens-tap/l1-before-tap.png`, `evidence/lens-tap/l3-after-tap.png` |
| Any change voids the approval | `bash scripts/replay.sh`, rows S5-04 and S5a-03 | `evidence/grant-and-consume/spender-voided.txt`, `evidence/grant-and-consume/lens-voided.png` |
| Hold works until the spend happens | `bash scripts/replay.sh`, rows S5a-06 and S4-24 (`409 held_after_approval`) | `scripts/replay.ts` (no screen file) |
| One spend per grant | `bash scripts/replay.sh`, rows S5a-01 and S5a-02 | `evidence/grant-and-consume/spender-consume.txt`, `evidence/grant-and-consume/receipts.jsonl` |
| The refusal count | `node scripts/refusal-count.ts <path to refusals.log>` | `scripts/refusal-count.ts` (no stored count) |

## Run (simulator)

1. `npm install` here and in `app/`.
2. Put the bot settings in `.env` here (see `.env.example`). Never commit it.
3. `npm run backend`
4. In `app/`: `npm run dev`, then `npm run simulate`.
5. From the requester account, post in the test group: `/request 7,800 USDC to Test Vendor A: Q4 hosting`
6. The card has two buttons: Hold and Ask why?. Ask why? posts a reply request in the card thread; the requester answers by replying to it.

## Demo data

The demo names (Northwind Hosting, Quillstack Design, Parkline Domains) are invented, and the amounts are small because real testnet USDC moves. The demo cap is set by `AOH_CAP_USDC` (50 in the video). It can only lower the 10,000 USDC cap, never raise it. Seed the history with `node scripts/seed-known-payee.ts <db> <chat> --payee "Northwind Hosting" --amount 24`.

## Known limits

- A packed `.ehpk` app needs a local backend on localhost:8787 until the backend is hosted.
- This repo builds and keeps no .ehpk file. Packing is a manual step: `bash scripts/pack.sh <path outside the repo>`.

- The lens follows the backend with a long poll (`fetch`), not a window timer. SDK 0.0.16 replaces window timers with shadow timers, which the host must tick, and the simulator does not tick them. Shadow timers exist so timers keep running while the Even app is in the background. How a phone treats a held 20-second `fetch` with the Even app in the background is not tested.
- The payee and reason text rule still accepts some rare invisible or stacking characters: accent marks stacked on one letter, a few rare joining letters that attach to the next character, hidden variation marks after Chinese or Japanese characters, hidden tag characters, and the object replacement character U+FFFC.
- NOT CHECKED HERE: strict time order across a Telegram line (no test covers this; see README Known limits)
- The Claude agent script's budget guard locks on the cost log's real path. Use one path for `AOH_ACTIONS_LOG` and make no hard link to that file: two hard links to one log get two locks, so two runs started at the same moment could each make one paid call.
- If every timer on the device fails, the lens stops reading until it is restarted.
- A demo cap (`AOH_CAP_USDC`) applies to new and amended requests only. A request created before a restart with a lower cap keeps its terms, and its "% of cap" can show more than 100%.
- The pairing alert counts its quiet times on the server clock. If that clock jumps, or the backend is out of reach for more than 30 seconds, the alert can show for up to 6 seconds or soon after a decision.
- The Arc transfer is testnet only (Arc Testnet, chain id 5042002), on one network, with test USDC. The spender holds a test key in its environment. No mainnet, no real money.
- The Arc demo pays one test address from a setting (`GG_ARC_PAYEE_ADDRESS`). The payee name in the approved terms is not mapped to an address.
- If the transfer send fails, the thread shows nothing; the approval is used and is not retried.
- On a nearly full disk, the approval can be used with nothing sent.

## Future work

- Name the agent's budget lock after the cost log's file identity (device and inode), so that hard links to the log share one lock.
- A rate cap on refusal-log lines from the agent hook. The hook listens on 127.0.0.1 only, so each refusal keeps its one line today.

- Voice approve and a short cancel window after an approve are planned. They are not in this build: an approve on the lens commits at once.

## Prior work and outside material

- Prior work: app/ started as a copy of Even Realities' minimal Even Hub template (the official starter), upgraded to SDK 0.0.16. The video tools come from outside this repo: video-studio, from my earlier NEAR hackathon project, and world-view-proto (take.mjs, render.mjs, server.mjs), which I built on Nov 24, during the contest.
- All lens footage in the video is new, from this app.
- Street footage in the video opening: Pexels video 3874684, used under the Pexels License (https://www.pexels.com/license/). The clip is not in this repository.
