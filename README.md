# Vidi

Nothing pays until you've seen it.

Vidi sends payment requests from AI agents and teammates in Telegram to your paired Even Realities G2 glasses. One tap approves one payment, saying "hold" stops it, and any edit cancels the approval. The Claude agent has only one tool, `submit_spend_request`, and no approve tool. The Telegram card has no approve button. After pairing, your glasses are the only approver.

Built for Heads Up: Even Realities Hackathon. The main track is Messaging & News, for the Telegram bot and group. The second track is AI Assistants & Work, for the Claude agent requests.

[![Demo video: the glasses view over a street walk, request #12 on screen. Click to play on Vimeo.](evidence/take/demo-thumb.png)](https://vimeo.com/1251073740)

**[Watch the 2-minute demo](https://vimeo.com/1251073740)** · [Site](https://vidi-wheat.vercel.app) · [Check it in 5 minutes](#check-it-in-5-minutes) · [How it works](#how-it-works) · [What is real and what is simplified](#what-is-real-and-what-is-simplified) · [Prior work](#prior-work-and-outside-material)

<p align="center">
  <img src="evidence/take/lens-12-card.png" width="280" alt="Glasses: request 12, 12 USDC to Northwind Hosting, known payee">
  <img src="evidence/take/lens-12-approved.png" width="280" alt="Glasses: APPROVED 15:01 after one tap">
  <img src="evidence/take/lens-14-void.png" width="280" alt="Glasses: APPROVAL VOID after the amount changed from 9 to 11 USDC">
</p>

Glasses frames from the Nov 29 live run, test data. Left: request #12 arrives. Middle: one tap approves it. Right: the requester changed #14 from 9 to 11 USDC after the approval, so Vidi cancelled it.

## Why glasses

Teams now let AI agents ask for money: a hosting bill, a domain renewal, a new designer. The request lands in Telegram while the person who can say yes is away from their desk. So either the agent pays on its own, or the payment waits for a laptop. With Vidi you see the exact amount, who gets paid and the reason on your glasses. You tap to approve, or say "hold" to stop it, while you keep walking. Your phone stays in your pocket.

## Shown live

One live run on 2026-11-29, in the official Even Hub simulator, against the hosted server and a real Telegram group, with test data:

- The Claude agent first asked for 80 test USDC, over the demo limit, and Vidi refused it with `422 REFUSED OVER_CAP`. Then it asked for 12.
- One tap approved request #12, 12 test USDC to Northwind Hosting. The glasses and the Telegram card showed APPROVED in the same frame, under 0.1 s apart.
- The payment program sent 12 test USDC on Arc testnet, [tx 0x7aff...2445](https://explorer.testnet.arc.io/tx/0x7aff77e1b3a3341c747fbd788af925f7660681e8d75fb90ec72b9f58300b2445). Vidi refused a second spend with the same approval.
- A spoken "hold" stopped request #13, 15 USDC to Quillstack Design, a payee the team had never paid. The server heard it 2.5 s after the word ended.
- The requester changed request #14 from 9 to 11 USDC after the approval. Vidi cancelled the approval, and the payment program got "409, nothing spent".

The green text in the demo video is real Vidi output from the simulator in this run. The street behind it is stock footage.

I tested Vidi only in the official Even Hub simulator 0.9.5 with SDK 0.0.16. I did not test it on G2 hardware or with the Even app in the background. Every run uses test data and test USDC on Arc testnet, with no mainnet and no real money.

## Check it in 5 minutes

You need Node 24 and this repository. `judge.sh` and `replay.sh` need no `npm install`, no keys and no `.env` file. The test suites need `npm install` here and in `app/` first. The hosted demo pairs with one pair of glasses, so you check the flow with these commands and the video. [JUDGE.md](JUDGE.md) has the full path.

```bash
# 43 rule checks, two read-only checks of the hosted server,
# and a read of the demo video's test payment on Arc testnet
JUDGE_RECEIPT=evidence/take/receipt-12.json bash scripts/judge.sh
# Prints: PASS 51, FAIL 0, WAIT 0, not checked 6

# The 43 rule checks only, with no network
bash scripts/replay.sh
# Prints one PASS line per check, 43 in all, then: PASS (1 not checked by replay)

# The test suites, after npm install here and in app/
node --test 'backend/test/**/*.test.ts'   # tests 798, pass 798, fail 0
node --test 'app/test/**/*.test.ts'       # tests 154, pass 154, fail 0
```

`replay.sh` starts the real Vidi backend on 127.0.0.1 with a fake Telegram inside the same program and a stand-in payment program. It makes no call to Telegram or to Arc. `judge.sh` runs the replay, sends two read-only requests to the hosted server, and reads one Arc testnet transaction. It writes nothing and needs no key. A server or network that is down or slow gives WAIT, never FAIL. Last run: 2026-11-29, 4.0 s.

The 6 "not checked" rows in `judge.sh` are strict time order across Telegram lines, which no test covers; the recipient address for request #12, because the backend does not record it; and four refusal codes the replay does not trigger, which unit tests cover: `BAD_SIGNATURE` and `DUPLICATE_REQUEST_KEY` (`backend/test/agentHook.test.ts`), `NOTE_NOT_ALLOWED` and `TRANSFER_MISMATCH` (`backend/test/transferNote.test.ts`). Vidi was called GlanceGate during the build, so some addresses keep that name.

## How it works

```mermaid
flowchart LR
    REQ["AI agent or teammate<br/>Telegram or signed hook<br/>no approve tool"] --> VIDI["Vidi backend<br/>keeps the request and its exact terms"]
    VIDI --> TG["Telegram card<br/>Hold and Ask why only"]
    VIDI --> G2["Paired G2 glasses<br/>the only approver"]
    G2 -->|"one tap or say hold"| VIDI
    REQ -->|"edit amount or payee"| VIDI
    VIDI -->|"on hold"| HELD["Held, nothing paid"]
    VIDI -->|"terms edited"| VOID["Approval cancelled"]
    VIDI -->|"one-use approval"| PAY["Separate payment program<br/>spends once"]
    PAY --> ARC["Arc testnet<br/>test USDC"]
    ARC -->|"read-only check"| VIDI
```

- A teammate posts `/request` in the Telegram group, or the Claude agent calls `submit_spend_request`, which sends a signed request to the backend. Vidi posts a card in the group and shows the same card on the paired glasses.
- The Telegram card has two buttons: Hold payment and Ask why?. Only a tap on the paired glasses approves.
- An approval covers the exact amount, currency, payee and reason. If the requester edits any of them, Vidi cancels the approval and the card waits for a new decision.
- A separate payment program waits for an approval, called a "grant" in the code, then uses it once, called a "consume". Vidi refuses a second spend, a spend after an edit and a spend after a hold. Each refusal posts one line in the card thread and shows "SPEND BLOCKED." on the glasses for a few seconds.
- With `--arc`, after a successful spend and only then, the payment program sends the approved amount as one test USDC transfer on Arc testnet: `node scripts/spender.ts consume <id> --arc --terms "<terms>"`.
- The payment program reports the transaction hash to Vidi (`POST /api/requests/:id/transfer-note`, signed with its own secret `GG_SPENDER_SECRET`). Vidi reads the receipt once from Arc testnet, read only, with no key, a 10 s limit and no retry. Then it posts one line in the card thread with the explorer link:
  - "Checked on Arc testnet: 12 USDC sent to the payee address." The receipt shows success and exactly one USDC transfer, from `GG_ARC_SPENDER_ADDRESS` to `GG_ARC_PAYEE_ADDRESS`, for exactly the approved amount, in a block after this spend. The token must report 6 decimals.
  - "Transfer does not match this approval." The amount, an address, the token or the receipt status is wrong. `refusals.log` gets one `TRANSFER_MISMATCH` line.
  - "Not checked by Vidi." Vidi cannot tell: a network error, a timeout, no receipt yet, or a missing setting.
- The check never changes an approval, a spend or a status code.
- Every decision works without voice. A tap approves, and the long-press menu has "Hold payment" and "Ask why?". Voice is a second way to hold.

## Telegram, in one place

- One bot works in the team group. It reads `/request`, `/amend` and `/hold`, and it posts every card and line there.
- Each card has two buttons: Hold payment and Ask why?.
- Ask why? asks the requester for a reason in the group. Their reply shows on the glasses under the card (`evidence/live/lens-why-reply-14.png`).
- The card thread gets one line for each approve, hold, refused spend and transfer check.
- An `/amend`, or an edit of the `/request` message by the requester, changes the terms. The old approval is then cancelled, and the card text and one thread line say so.
- Pairing starts with `/pair` in a private chat with the bot. The bot answers with a six-digit code that lasts ten minutes.

Telegram has no approve button because your glasses are the only approver.

## Proof

Each claim, the command that checks it, and the files that show it. `evidence/README.md` says what each file shows. Test data only.

| Claim | What runs | Proof file |
| --- | --- | --- |
| Only the paired glasses can approve | `bash scripts/replay.sh`, rows S4-03 and §9-NOT_PAIRED | `evidence/lens-tap/l1-before-tap.png`, `evidence/lens-tap/l3-after-tap.png` |
| Only a tap on the glasses creates an approval | `node --test backend/test/grantOrigin.test.ts`, test "no route except the lens approve creates a grant" | `backend/test/grantOrigin.test.ts` |
| Any change cancels the approval | `bash scripts/replay.sh`, rows S5-04 and S5a-03 | `evidence/grant-and-consume/spender-voided.txt`, `evidence/take/lens-14-void.png` |
| Hold works until the spend happens | `bash scripts/replay.sh`, rows S5a-06 and S4-24 (`409 held_after_approval`) | `scripts/replay.ts` |
| Each approval spends once | `bash scripts/replay.sh`, rows S5a-01 and S5a-02 | `evidence/grant-and-consume/spender-consume.txt`, `evidence/grant-and-consume/receipts.jsonl` |
| The payment program paid request #12 from the video on Arc testnet | `JUDGE_RECEIPT=evidence/take/receipt-12.json bash scripts/judge.sh` | `evidence/take/receipt-12.json`, which holds the request, the terms hash, the approval and the tx hash |
| An earlier test payment, from the Nov 28 build run | `bash scripts/judge.sh` with no setting; [tx 0x59b1...8a7b](https://explorer.testnet.arc.io/tx/0x59b17b188ea1169d63b4dc3b527f36e407f3ad58b6babb159be53b6eb6a38a7b) | `evidence/arc/transfer-ledger.jsonl` |
| The glasses show the same terms as the Telegram card | `node --test app/test/screens.test.ts`, test "lens agent card shows the same amount currency payee and reason as the Telegram card" | `evidence/lens-queue/l1-agent-40-char-payee.png` |
| Refused spends show on the glasses and in the thread | `node --test backend/test/spendRefusalThread.test.ts app/test/screens.test.ts` | `evidence/spend-blocked/already-used.png` |
| The refusal count | `node scripts/refusal-count.ts <path to refusals.log>` | `scripts/refusal-count.ts` |

For request #12, the recipient row in `judge.sh` stays "not checked", because the backend does not record the payee address. Vidi's own check in the live run compared the transfer with its setting and posted "Checked on Arc testnet: 12 USDC sent to the payee address." in the card thread.

## Folder map

- `app/`: the glasses app for the Even Realities G2 (Even Hub).
- `backend/`: Vidi itself. Telegram intake, the signed agent hook, decisions, the approve and spend routes, and the card thread.
- `scripts/`: the stand-in payment program, the Claude agent script, the replay check, the refusal count, the Arc transfer and packing.
- `site/`: the one-page website at https://vidi-wheat.vercel.app.
- `deploy/`: the hosted backend. The container image, the proxy file and the run guide.
- `evidence/`: screens and logs for each claim. `evidence/README.md` lists them.
- `JUDGE.md`: a five-minute path to check each claim.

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
- Sound above a level starts one 2-second clip. The glasses send the clip to the Vidi backend (`POST /api/voice`).
- On the hosted backend, speech to text runs inside the same container: whisper.cpp with the base.en model on 127.0.0.1 (`deploy/Dockerfile`, `deploy/start.sh`, `backend/src/whisper.ts`). A local run uses Parakeet (parakeet-mlx) on the same machine unless `AOH_SPEECH_ENGINE=whisper` is set. No outside speech service gets the audio.
- On the hosted backend, Vidi's code writes no audio to disk. The local Parakeet engine writes each clip to a temporary folder and deletes it after the call (`backend/src/parakeet.ts`).
- The log keeps only the length of the heard text, the action and the delay (`voice.heard`), not the words. The backend keeps heard words only when they are a hold. Any other speech is stored and answered as empty text.
- Only the exact phrase "hold" or "hold payment" acts (`backend/src/speech.ts`, `matchCommand`). Saying "approve" does nothing, because only a tap approves.
- The glasses never show other words they heard. They show "Heard something. Say hold or tap."
- You can turn the mic off from the long-press menu ("Mic on/off"). With the mic off, the card says so, and "Hold payment" in the same menu still holds. The mic is on again when the app starts.

## What is real and what is simplified

| Part | Status |
| --- | --- |
| Glasses as the only approver | Real. Telegram has no approve route, and the Claude agent has only `submit_spend_request`. `replay.sh` and the `grantOrigin` test check this. |
| One-use approvals, cancel on edit, hold until spent | Real. A second spend, a spend after an edit and a spend after a hold each get a 409 and spend nothing. |
| Arc testnet payment and Vidi's check of it | Real, on Arc testnet with test USDC only. No mainnet, no real money. |
| Voice hold | Real. whisper.cpp runs inside the hosted container; a local run uses Parakeet. No outside speech service gets the audio. Saying "approve" does nothing. |
| G2 hardware | Not tested. I tested Vidi only in Even Hub simulator 0.9.5 with SDK 0.0.16, and not with the Even app in the background. |
| Who owns the payee address | Simplified. The demo pays one test address from a setting, `GG_ARC_PAYEE_ADDRESS`. Vidi does not map the payee name in the terms to an address. |
| The wallet obeys Vidi | Simplified. The stand-in payment program asks Vidi first by choice. A wallet that needs Vidi's signature, such as a two-signature Safe or a provider wallet policy, is future work. |

<details>
<summary>All known limits</summary>

- The backend is hosted at https://glancegate.169.58.102.224.sslip.io. A packed glasses app calls it only when built with `VITE_AOH_BACKEND_URL` set to that address (see deploy/README.md); the default build calls localhost:8787.
- If the backend stops while a Telegram message is being sent, that card or thread line can be posted twice after the restart. Approvals and spends are not affected.
- Containers on the same Docker network can reach every backend route. The hook and note routes are signed; grant and consume rely on the terms hash.
- This repo builds and keeps no .ehpk file. Packing is a manual step: `bash scripts/pack.sh <path outside the repo>`.
- The glasses app follows the backend with a long poll (`fetch`), not a window timer. SDK 0.0.16 replaces window timers with shadow timers, which the host must tick, and the simulator does not tick them. Shadow timers exist so timers keep running while the Even app is in the background. How a phone treats a held 20-second `fetch` with the Even app in the background is not tested.
- The payee and reason text rule still accepts some rare invisible or stacking characters: accent marks stacked on one letter, a few rare joining letters that attach to the next character, hidden variation marks after Chinese or Japanese characters, hidden tag characters, and the object replacement character U+FFFC.
- Strict time order across Telegram lines is not checked: no test covers it. The replay prints this as its one "not checked" line.
- The demo seed script (`scripts/seed-known-payee.ts`) writes one used approval of test data, with no tap on the glasses, so that a payee is known before the take. It is an offline step, not a route.
- The Claude agent script's budget guard locks on the cost log's real path. Use one path for `AOH_ACTIONS_LOG` and make no hard link to that file: two hard links to one log get two locks, so two runs started at the same moment could each make one paid call.
- If every timer on the device fails, the glasses app stops reading until it is restarted.
- A demo cap (`AOH_CAP_USDC`) applies to new and amended requests only. A request created before a restart with a lower cap keeps its terms, and its "% of cap" can show more than 100%.
- The pairing alert counts its quiet times on the server clock. If that clock jumps, or the backend is out of reach for more than 30 seconds, the alert can show for up to 6 seconds or soon after a decision.
- The Arc transfer is testnet only (Arc Testnet, chain id 5042002), on one network, with test USDC. The payment program holds a test key in its environment. No mainnet, no real money.
- The Arc demo pays one test address from a setting (`GG_ARC_PAYEE_ADDRESS`). The payee name in the approved terms is not mapped to an address. The backend's transfer check compares the transfer with that same setting, so a "Checked" line proves the amount reached that address after this spend, not that the payee name owns it.
- A transfer made up to 2 minutes before the spend can still count as a match.
- The transfer check reads the chain once per note. If the receipt is not there yet, the line stays "Not checked by Vidi." and the backend does not ask again.
- If the transfer send fails, the thread shows nothing; the approval is used and is not retried.
- On a nearly full disk, the approval can be used with nothing sent.

</details>

## Future work

- Name the agent's budget lock after the cost log's file identity (device and inode), so that hard links to the log share one lock.
- A rate cap on refusal-log lines from the agent hook. The hook is not reachable from outside: locally the backend listens on 127.0.0.1, and when hosted the proxy does not pass the hook. So each refusal keeps its one line today.
- A Telegram message to the approver when a second device tries to pair. Today the alert shows on the glasses only.
- A key on the glasses that cannot be copied out (WebCrypto `crypto.subtle`), if the Even WebView supports it. Not tested.
- A Telegram Mini App for requesters: a request form, history and receipts.
- Make Vidi a second signer on the team wallet. Today the stand-in wallet asks Vidi first by choice. With a Safe that needs two signatures, or a wallet policy at a provider such as Privy or Turnkey, the wallet could not pay without the approval from the glasses.
- Voice approve and a short cancel window after an approve are planned. They are not in this build: an approve on the glasses commits at once.

## Prior work and outside material

- `app/` started from Even Realities' official minimal Even Hub template, the starter the hackathon setup guide points to, upgraded to SDK 0.0.16. Everything else in this repository was built during the hackathon.
- The video tools live outside this repository: `video-studio`, from my earlier NEAR hackathon project, and `world-view-proto`, which I built on Nov 24 during this contest.
- All glasses frames in the demo video are new output from this app.
- Street footage in the demo video: "SINGAPORE - Chinatown at Night - 4K 60fps (UHD)" by POPtravel, Wikimedia Commons, CC BY 3.0 (https://creativecommons.org/licenses/by/3.0/). The clip is not in this repository.
