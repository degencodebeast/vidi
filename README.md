# Vidi

Nothing pays until you've seen it.

Vidi turns spend requests from AI agents and teammates in Telegram into a gate on your paired glasses: one tap grants one spend, saying hold stops it, and any edit voids it.

Built for Heads Up: Even Realities Hackathon. Demo video: https://vimeo.com/1251073740 · Site: https://vidi-wheat.vercel.app · Code: https://github.com/degencodebeast/vidi

## Why glasses

An AI agent or a teammate asks for money while you are away from your desk. You see the exact amount, payee and reason on your glasses. You approve with a tap on the temple, or say "hold" to stop it, while you keep walking. Your phone stays in your pocket, and after pairing your glasses are the only approver.

## Shown live

One live run on 2026-11-29, in the official Even Hub simulator against the hosted server and a real Telegram group (test data):

- A tap approved request #12. The glasses and the Telegram card showed APPROVED in the same frame, under 0.1 s apart.
- The spender sent 12 test USDC on Arc Testnet ([tx 0x7aff...2445](https://explorer.testnet.arc.io/tx/0x7aff77e1b3a3341c747fbd788af925f7660681e8d75fb90ec72b9f58300b2445)). A second spend with the same approval was refused.
- A spoken "hold" stopped request #13 (new payee). The server heard it 2.5 s after the word ended.
- Request #14 was edited from 9 to 11 USDC after the approval. Vidi voided the approval, and the spender got 409, nothing spent.

The green text in the demo video is real Vidi output, captured from the simulator during this run. The street is stock footage, used to show what wearing it feels like.

## What is new

- You approve on the glasses you wear. One tap grants one spend.
- The glasses show the same amount, payee and reason as the Telegram card.
- The agent cannot approve itself. The Telegram card has no approve button: people in the thread can only hold or ask why.
- Any edit voids the approval. Hold works until the spend happens.

Tested in the simulator only (Even Hub simulator 0.9.5, SDK 0.0.16). Not tested on G2 hardware or with the Even app in the background. Test data only. The one optional transfer uses test USDC on Arc Testnet; no mainnet, no real money.

## Check it in 5 minutes (no keys)

You need Node 24 and this repository. No npm install is needed. You need no keys, no `.env` file and no network. The replay starts only a local backend on 127.0.0.1, with a fake Telegram inside the same program and a stand-in spender. It makes no call to Telegram or to Arc.

The hosted demo has one approver: the glasses of the person who runs it. So a judge checks the flow with the replay and the video, not by pairing. See [JUDGE.md](JUDGE.md).

The table was run on commit 7ed686e, the parent of the commit that set these counts.

| Do this | You see |
| --- | --- |
| `bash scripts/replay.sh` | One `PASS <row> ...` line per check, 43 in all. The last two lines are: `NOT CHECKED HERE: strict time order across a Telegram line (no test covers this; see README Known limits)` and `PASS (1 not checked by replay)`. The exit code is 0. |
| `node --test 'backend/test/**/*.test.ts'` | `ℹ tests 798`, `ℹ pass 798`, `ℹ fail 0` |
| `node --test 'app/test/**/*.test.ts'` | `ℹ tests 154`, `ℹ pass 154`, `ℹ fail 0` |
| Open the [Arc Testnet transaction](https://explorer.testnet.arc.io/tx/0x59b17b188ea1169d63b4dc3b527f36e407f3ad58b6babb159be53b6eb6a38a7b) (test USDC, sent 2026-11-28) | One test transfer after one approval. The send and the paid state are in `evidence/arc/transfer-ledger.jsonl`. No mainnet, no real money. |
| Open the [demo video's test transfer](https://explorer.testnet.arc.io/tx/0x7aff77e1b3a3341c747fbd788af925f7660681e8d75fb90ec72b9f58300b2445) (test USDC, sent 2026-11-29), or check it with `JUDGE_RECEIPT=evidence/take/receipt-12.json bash scripts/judge.sh` | Request #12 in the video: one lens approve, one spend, then 12 test USDC on Arc Testnet. `evidence/take/receipt-12.json` holds the request, the terms hash, the grant and the tx hash. The recipient row stays "not checked": the backend does not record the payee address. Its own check compared the transfer with its setting and posted "Checked on Arc testnet: 12 USDC sent to the payee address." in the card thread. |
| Read the [Proof](#proof) table below | One row per claim, with the command and the proof files for it. |

Vidi was called GlanceGate during the build; some addresses keep that name.

## Folder map

- `app/`: the lens app for the Even Realities G2 (Even Hub).
- `backend/`: the gate. Telegram intake, the signed agent hook, decisions, the grant and consume routes, and the card thread.
- `scripts/`: the stand-in spender, the Claude agent script, the replay check, the refusal count, the Arc transfer and packing.
- `deploy/`: the hosted backend. The container image, the proxy file and the run guide.
- `evidence/`: screens and logs for each claim. `evidence/README.md` lists them.
- `JUDGE.md`: a five-minute path to check each claim.

## How it works

- A teammate posts `/request` in the Telegram group, or an AI agent sends a signed request to the backend hook. The backend posts a card in the group and shows the same card on the paired lens.
- The card has two buttons: Hold and Ask why?. Only a tap on the paired lens approves.
- An approval is bound to the exact amount, currency, payee and reason. An edit voids it, and the card waits for a new decision.
- The spender polls the gate until it is granted, then spends once. A second spend, a spend after an edit and a spend after a hold are refused. Each refusal posts one line in the card thread and shows "SPEND BLOCKED." on the lens for a few seconds.
- With `--arc`, after a `200` consume and only then, the spender sends the granted amount as one test USDC transfer on Arc Testnet: `node scripts/spender.ts consume <id> --arc --terms "<terms>"`.
- When the send returns a tx hash, the spender reports it to the backend (`POST /api/requests/:id/transfer-note`, signed with its own secret `GG_SPENDER_SECRET`). The backend answers at once. Then it reads the transaction receipt once from Arc Testnet (read only, no key, 10 s limit, no retry) and posts one card-thread line with the explorer link:
  - "Checked on Arc testnet: 12 USDC sent to the payee address." The receipt shows success and exactly one USDC transfer, from `GG_ARC_SPENDER_ADDRESS` to `GG_ARC_PAYEE_ADDRESS`, for exactly the approved amount, in a block after this spend. The token must report 6 decimals.
  - "Transfer does not match this approval." The amount, an address, the token or the receipt status is wrong. `refusals.log` gets one `TRANSFER_MISMATCH` line (source `note`).
  - "Not checked by Vidi." The backend cannot tell: an RPC error, a timeout, no receipt or block yet, or a missing setting.
- The check covers the amount, the token, the sender address, the payee address and that the transfer came after this spend (the block time against the consume time). A transfer in an older block gives "Transfer does not match this approval." It does not cover who owns the payee address: that address is one setting, not the payee name in the terms. A check never changes a grant, a consume or a status code.
- Every decision works without voice: tap approves, and the long-press menu has "Hold payment" and "Ask why?". Voice is a second way to hold, not the only one.

## Telegram, in one place

- One bot works in the team group. It reads `/request`, `/amend` and `/hold`, and it posts every card and line there.
- Each card has two inline buttons: Hold payment and Ask why?.
- Ask why? asks the requester for a reason in the group. Their reply shows on the lens under the card (`evidence/live/lens-why-reply-14.png`).
- The card thread gets one line for each approve, hold, refused spend and transfer check.
- An `/amend`, or an edit of the `/request` message by the requester, changes the terms. The old approval is then void: the card text and one thread line say so.
- Pairing starts with `/pair` in a private chat with the bot. The bot answers with a six-digit code that lasts ten minutes.

Approve is deliberately not in Telegram: the glasses are the only approver.

## Proof

Each claim, what runs, and the files that show it. `JUDGE.md` has the full path to check them. `evidence/README.md` says what each file shows. Test data only.

| Claim | What runs | Proof file |
| --- | --- | --- |
| Only the paired lens can approve | `bash scripts/replay.sh`, rows S4-03 and §9-NOT_PAIRED | `evidence/lens-tap/l1-before-tap.png`, `evidence/lens-tap/l3-after-tap.png` |
| Any change voids the approval | `bash scripts/replay.sh`, rows S5-04 and S5a-03 | `evidence/grant-and-consume/spender-voided.txt`, `evidence/grant-and-consume/lens-voided.png` |
| Hold works until the spend happens | `bash scripts/replay.sh`, rows S5a-06 and S4-24 (`409 held_after_approval`) | `scripts/replay.ts` (no screen file) |
| One spend per grant | `bash scripts/replay.sh`, rows S5a-01 and S5a-02 | `evidence/grant-and-consume/spender-consume.txt`, `evidence/grant-and-consume/receipts.jsonl` |
| The replay and the real payment, in one command | `bash scripts/judge.sh`: the replay, two read-only checks of the hosted server, and a read of one Arc Testnet transfer. It sends no write to the hosted server and needs no key. It needs no install: in a copy of the repository with no `node_modules` it ran in about 2.5 s on one run (Node 24). It checks the 2026-11-28 evidence transfer (request 14, 12 USDC), not a later one. A server or RPC that is down or slow gives WAIT, never FAIL. | `evidence/arc/transfer-ledger.jsonl` |
| The refusal count | `node scripts/refusal-count.ts <path to refusals.log>` | `scripts/refusal-count.ts` (no stored count) |
| The lens shows the same terms as the card | `node --test app/test/screens.test.ts`, test "lens agent card shows the same amount currency payee and reason as the Telegram card" | `evidence/lens-queue/l1-agent-40-char-payee.png` |
| Only a lens approve creates a grant | `node --test backend/test/grantOrigin.test.ts`, test "no route except the lens approve creates a grant" | `backend/test/grantOrigin.test.ts` |
| Refused spends show on the lens and in the thread | `node --test backend/test/spendRefusalThread.test.ts app/test/screens.test.ts`, tests "second consume posts one already used line in the thread", "consume of a voided approval posts one void line", "consume while held posts one hold line" and "lens shows spend blocked for 5 s after a refused consume" | `evidence/spend-blocked/already-used.png` |
| One real test transfer after one approval | Open the Arc Testnet explorer: https://explorer.testnet.arc.io/tx/0x59b17b188ea1169d63b4dc3b527f36e407f3ad58b6babb159be53b6eb6a38a7b | `evidence/arc/transfer-ledger.jsonl` |

## Run (simulator)

1. `npm install` here and in `app/`.
2. Put the bot settings in `.env` here (see `.env.example`). Never commit it.
3. `npm run backend`
4. In `app/`: `npm run dev`, then `npm run simulate`.
5. From the requester account, post in the test group: `/request 15 USDC to Quillstack Design: brand refresh for the December launch`. Only allowlisted requesters can post (set in `.env`). Others get "Refused: only allowlisted requesters can post requests."
6. The card has two buttons: Hold and Ask why?. Ask why? posts a reply request in the card thread; the requester answers by replying to it.
7. To see what the Claude agent did in plain lines: `node scripts/claude-agent.ts | node scripts/show-agent-receipt.ts` (test data; needs `ANTHROPIC_API_KEY`, `AOH_HOOK_SECRET` and `AOH_ACTIONS_LOG` set).

## Demo data

The demo names (Northwind Hosting, Quillstack Design, Parkline Domains) are invented, and the amounts are small because real testnet USDC moves. The demo cap is set by `AOH_CAP_USDC` (50 in the video). It can only lower the 10,000 USDC cap, never raise it. Seed the history with `node scripts/seed-known-payee.ts <db> <chat> --payee "Northwind Hosting" --amount 24`.

## Microphone and privacy

- The glasses open the mic only while a payment card shows (screens L1, L5, L7). On every other screen the mic is closed (`app/src/voice.ts`, `micWanted`).
- Sound above a level starts one 2-second clip. The lens sends the clip to the Vidi backend (`POST /api/voice`).
- On the hosted backend, speech to text runs inside the same container: whisper.cpp with the base.en model on 127.0.0.1 (`deploy/Dockerfile`, `deploy/start.sh`, `backend/src/whisper.ts`). A local run uses Parakeet (parakeet-mlx) on the same machine unless `AOH_SPEECH_ENGINE=whisper` is set. No outside speech service gets the audio.
- On the hosted backend, Vidi's code writes no audio to disk. The local Parakeet engine writes each clip to a temporary folder and deletes it after the call (`backend/src/parakeet.ts`).
- The log keeps only the length of the heard text, the action and the delay (`voice.heard`), not the words. The backend keeps heard words only when they are a hold. Any other speech is stored and answered as empty text.
- Only the exact phrase "hold" or "hold payment" acts (`backend/src/speech.ts`, `matchCommand`). "approve" said aloud never approves: approve is a tap only.
- The glasses never show other words they heard. They show "Heard something. Say hold or tap."
- The wearer can turn the mic off from the long-press menu ("Mic on/off"). With the mic off, the card says so, and "Hold payment" in the same menu still holds. The mic is on again when the app starts.

## Known limits

- The backend is hosted at https://glancegate.169.58.102.224.sslip.io. A packed lens app calls it only when built with `VITE_AOH_BACKEND_URL` set to that address (see deploy/README.md); the default build calls localhost:8787.
- If the backend stops while a Telegram message is being sent, that card or thread line can be posted twice after the restart. Approvals and spends are not affected.
- Containers on the same Docker network can reach every backend route. The hook and note routes are signed; grant and consume rely on the terms hash.
- This repo builds and keeps no .ehpk file. Packing is a manual step: `bash scripts/pack.sh <path outside the repo>`.
- The lens follows the backend with a long poll (`fetch`), not a window timer. SDK 0.0.16 replaces window timers with shadow timers, which the host must tick, and the simulator does not tick them. Shadow timers exist so timers keep running while the Even app is in the background. How a phone treats a held 20-second `fetch` with the Even app in the background is not tested.
- The payee and reason text rule still accepts some rare invisible or stacking characters: accent marks stacked on one letter, a few rare joining letters that attach to the next character, hidden variation marks after Chinese or Japanese characters, hidden tag characters, and the object replacement character U+FFFC.
- Strict time order across Telegram lines is not checked: no test covers it. The replay prints this as its one "not checked" line.
- The demo seed script (`scripts/seed-known-payee.ts`) writes one used approval of test data, with no lens tap, so that a payee is known before the take. It is an offline step, not a route.
- The Claude agent script's budget guard locks on the cost log's real path. Use one path for `AOH_ACTIONS_LOG` and make no hard link to that file: two hard links to one log get two locks, so two runs started at the same moment could each make one paid call.
- If every timer on the device fails, the lens stops reading until it is restarted.
- A demo cap (`AOH_CAP_USDC`) applies to new and amended requests only. A request created before a restart with a lower cap keeps its terms, and its "% of cap" can show more than 100%.
- The pairing alert counts its quiet times on the server clock. If that clock jumps, or the backend is out of reach for more than 30 seconds, the alert can show for up to 6 seconds or soon after a decision.
- The Arc transfer is testnet only (Arc Testnet, chain id 5042002), on one network, with test USDC. The spender holds a test key in its environment. No mainnet, no real money.
- The Arc demo pays one test address from a setting (`GG_ARC_PAYEE_ADDRESS`). The payee name in the approved terms is not mapped to an address. The backend's transfer check compares the transfer with that same setting, so a "Checked" line proves the amount reached that address after this spend, not that the payee name owns it.
- A transfer made up to 2 minutes before the spend can still count as a match.
- The transfer check reads the chain once per note. If the receipt is not there yet, the line stays "Not checked by Vidi." and the backend does not ask again.
- If the transfer send fails, the thread shows nothing; the approval is used and is not retried.
- On a nearly full disk, the approval can be used with nothing sent.

## Future work

- Name the agent's budget lock after the cost log's file identity (device and inode), so that hard links to the log share one lock.
- A rate cap on refusal-log lines from the agent hook. The hook is not reachable from outside: locally the backend listens on 127.0.0.1, and when hosted the proxy does not pass the hook. So each refusal keeps its one line today.
- A Telegram message to the approver when a second device tries to pair. Today the alert shows on the lens only.
- A key on the lens that cannot be copied out (WebCrypto `crypto.subtle`), if the Even WebView supports it. Not tested.
- A Telegram Mini App for requesters: a request form, history and receipts.
- Make Vidi a second signer on the team wallet. Today the stand-in wallet asks Vidi first by choice. With a Safe that needs two signatures, or a wallet policy at a provider such as Privy or Turnkey, the wallet could not pay without the approval from the glasses.
- Voice approve and a short cancel window after an approve are planned. They are not in this build: an approve on the lens commits at once.

## Prior work and outside material

- Prior work: app/ started as a copy of Even Realities' minimal Even Hub template (the official starter), upgraded to SDK 0.0.16. The video tools come from outside this repo: video-studio, from my earlier NEAR hackathon project, and world-view-proto (take.mjs, render.mjs, server.mjs), which I built on Nov 24, during the contest.
- All glasses footage in the video is new, from this app.
- Street footage in the demo video: "SINGAPORE - Chinatown at Night - 4K 60fps (UHD)" by POPtravel, Wikimedia Commons, CC BY 3.0 (https://creativecommons.org/licenses/by/3.0/). The clip is not in this repository. The green glasses text laid over it is real Vidi output from the simulator.
