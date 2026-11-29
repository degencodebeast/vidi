# Judge guide

The hosted demo has one approver: the glasses of the person who runs it. So you check the flow with the replay and the video, not by pairing.

Vidi turns spend requests from AI agents and teammates in Telegram into a gate on your paired glasses: one tap grants one spend, saying hold stops it, and any edit voids it. This page shows how to check each claim in about five minutes. You need Node 24 and this repository. You need no keys, no network and no `.env` file. All data is made-up test data. No real payments happen.

Tested in the simulator only. Not tested on G2 hardware.

## 0. One command

```
bash scripts/judge.sh
```

It runs the replay (no network), then reads the hosted server with GET only, then reads one Arc Testnet transfer by JSON-RPC. The health check passes on a 200 answer. The private-route check (`/hook/request`) passes on a 503 answer, or on a 404 answer whose body is not JSON. A JSON 404 or a 200 is a FAIL, because the backend itself answered. The transfer it checks is the 2026-11-28 evidence transfer (request 14, 12 USDC, `evidence/arc/transfer-ledger.jsonl`). Set `JUDGE_RECEIPT` to check another receipt, and `JUDGE_PAYEE` to also check the recipient address. A bad `JUDGE_*` setting (a URL that is not http or https, a URL with a user name or password, a payee that is not an address, an amount that is not a whole number) is a FAIL. It ends with `PASS n, FAIL n, WAIT n, not checked n`. It exits 1 on any FAIL. WAIT is not a FAIL. WAIT means one of these:

- no answer (network or DNS), or a timeout;
- HTTP 429, or any other HTTP status from the RPC that is not 200 to 299;
- an HTTP 5xx answer from the hosted server (a closed route that answers 5xx other than 503 also gives WAIT);
- an RPC body that is not JSON, or a JSON-RPC error;
- a malformed answer from the RPC (a field with the wrong form, or a missing field);
- a known transaction with no receipt yet;
- a transaction the RPC does not know, when the RPC also cannot give a block number.

A well-formed transaction hash that the RPC does not know, while it gives a block number, is a FAIL ("not on chain"). A hash that is not 0x and 64 hex digits is a FAIL. The replay part needs no network; the live part needs it. It names the four refusal codes the replay does not check.

## 1. Run the replay

```
bash scripts/replay.sh
```

The replay starts the real backend with a fake Telegram inside the same program and a stand-in spender. It runs with no keys. It prints one line per check: `PASS <row> <what was checked>` or `FAIL <row> <what failed>`. It exits non-zero on any FAIL.

A good run ends with these two lines:

```
NOT CHECKED HERE: strict time order across a Telegram line (no test covers this; see README Known limits)
PASS (1 not checked by replay)
```

The "not checked" line is on purpose. The replay says what it does not prove.

The row names come from the contract: `S4-..` is a state change, `S5-..` is a grant gate answer, `S5a-..` is a consume answer, `§9-<CODE>` is a refusal code.

Rows to read first:

| Row | What it proves |
| --- | --- |
| `S4-03` | The card has Hold and Why only. A Telegram approve does nothing. Only the lens approve commits. |
| `§9-NOT_PAIRED` | A lens decision with no device token is refused. |
| `S5-04`, `S5a-03` | After an amend, the old hash answers `409 voided_after_edit`, and the old grant spends nothing. |
| `S5a-06` | Approve, then hold, then consume with the issued grant answers `409 held_after_approval`. |
| `S5a-01`, `S5a-02` | The first consume answers `200 consumed`. A repeat answers `409 already_consumed`. |
| `§8-voice` | `voice: recognised text only`. The recognised words go straight into the decision code. "hold" holds. "approve" decides nothing. No speech model runs in the replay. |

On a pass, the replay deletes its temp folder. On a fail, it keeps the folder and names it on stderr.

## 2. Run the tests

```
node --test 'backend/test/**/*.test.ts'
node --test 'app/test/**/*.test.ts'
```

Each prints one line per test, then a summary. A good run shows `ℹ fail 0`. The backend run shows 798 tests. The app run shows 154 tests.

Type checks (run `npm install` here and in `app/` first; no output means no errors):

```
node_modules/.bin/tsc -p backend/tsconfig.json --noEmit
app/node_modules/.bin/tsc -p app --noEmit
```

Helper tests for the simulator driver (one test is skipped on purpose):

```
node --test .claude/skills/verify/helpers/sim.test.mjs .claude/skills/verify/helpers/opening.test.mjs
```

To pack the lens app into an `.ehpk` file, run `bash scripts/pack.sh <path outside this repository>`. The backend is hosted at https://glancegate.169.58.102.224.sslip.io. A packed lens app calls it only when built with `VITE_AOH_BACKEND_URL` set to that address (see deploy/README.md); the default build calls localhost:8787. This repo builds and keeps no .ehpk file.

## 3. Check each claim

The README proof table has one row per claim. Each row names the command and the proof files. The proof files are in `evidence/`. `evidence/README.md` has one row per file with what it shows and the exact test data.

| Claim | Command | Proof files |
| --- | --- | --- |
| Only the paired lens can approve | `bash scripts/replay.sh` (rows `S4-03`, `§9-NOT_PAIRED`) | `evidence/lens-tap/l1-before-tap.png`, `evidence/lens-tap/l3-after-tap.png` |
| Any change voids the approval | `bash scripts/replay.sh` (rows `S5-04`, `S5a-03`) | `evidence/grant-and-consume/spender-voided.txt`, `evidence/grant-and-consume/lens-voided.png` |
| Hold works until the spend happens | `bash scripts/replay.sh` (rows `S5a-06`, `S4-24`): the gate answers `held_after_approval` | no screen file; the replay line is the proof |
| One spend per grant | `bash scripts/replay.sh` (rows `S5a-01`, `S5a-02`) | `evidence/grant-and-consume/spender-consume.txt`, `evidence/grant-and-consume/receipts.jsonl` |
| The refusal count | `node scripts/refusal-count.ts <path to refusals.log>` | none stored; the count needs a live backend run (see below). The replay prints `§9-<CODE>` lines for 13 of the 17 refusal codes |

The stand-in spender is `scripts/spender.ts`. `spender grant <id> --terms "..."` polls the gate until it answers `granted`. `spender consume <id>` spends once. `spender consume <id> --again` tries a second spend and must fail.

The refusal count reads the `refusals.log` file that the backend writes (the path is `AOH_REFUSALS_LOG`, default `refusals.log`). It prints one line: `refusals: <total> total (<CODE> <n>, ...)`. The replay deletes its own log on a pass, so the count cannot run on a replay. It needs a log from a live backend run, which needs bot settings; no sample log is stored. The count code is tested in `backend/test/refusalCount.test.ts`.

The replay prints a `§9-<CODE>` line for 13 of the 17 refusal codes: `OVER_CAP`, `NOT_APPROVER`, `NOT_REQUESTER`, `NOT_ORIGINAL_REQUESTER`, `ALREADY_DECIDED`, `STALE_TERMS`, `BAD_FORMAT`, `ALREADY_CONSUMED`, `PAIR_LOCKED`, `NOT_PAIRED`, `BAD_PAIR_CODE`, `VOIDED_AFTER_EDIT` and `HELD_AFTER_APPROVAL`. Two others, `BAD_SIGNATURE` and `DUPLICATE_REQUEST_KEY`, come from the signed agent hook (`POST /hook/request`). The replay does not drive the hook; `backend/test/agentHook.test.ts` covers both codes. `NOTE_NOT_ALLOWED` and `TRANSFER_MISMATCH` come from the spender's transfer note; `backend/test/transferNote.test.ts` covers both.

Optional, 30 seconds: the first real test transfer (2026-11-28). After one lens approve and one spend, the spender sent 12 test USDC on Arc Testnet. Open https://explorer.testnet.arc.io/tx/0x59b17b188ea1169d63b4dc3b527f36e407f3ad58b6babb159be53b6eb6a38a7b and check the token transfer of 12 USDC. `evidence/arc/transfer-ledger.jsonl` holds the spender's ledger lines for it (`sending`, `sent`, `paid`). The spender reports the tx hash. The backend then reads the receipt once from Arc Testnet. The thread line "Checked on Arc testnet: 12 USDC sent to the payee address." means a success receipt with exactly one USDC transfer of the approved amount, from the spender address to the payee address in the backend settings, in a block after this spend. It proves the amount reached that address after this spend, not that the payee name owns it. A transfer made up to 2 minutes before the spend can still count, for clock drift. A wrong amount, address, token or status, or an older block, gives "Transfer does not match this approval." and one `TRANSFER_MISMATCH` refusal line. If the backend cannot read the chain, the line stays "Not checked by Vidi." `backend/test/transferNote.test.ts` covers each case with a fake RPC.

The transfer in the demo video (request #12, 2026-11-29) has its own receipt: `JUDGE_RECEIPT=evidence/take/receipt-12.json bash scripts/judge.sh`. It holds the request, the terms hash, the grant and the tx hash https://explorer.testnet.arc.io/tx/0x7aff77e1b3a3341c747fbd788af925f7660681e8d75fb90ec72b9f58300b2445. It has no payee address, because the backend does not record one: its own check compared the transfer with its setting and posted "Checked on Arc testnet: 12 USDC sent to the payee address." in the card thread. So the recipient row prints as not checked.

## 4. What is not proved

- No JSON proof files by endpoint, status and state (for example `grant-202-pending.json`). They are future work. Today the replay lines are the proof.
- No G2 hardware test.
- No test of the Even app in the background.
- The text rule for payee and reason still accepts some rare invisible characters. `README.md` lists them under Known limits.
- A real speech model decides nothing in the replay. See the `§8-voice` row.
