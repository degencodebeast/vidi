---
name: verify
description: Drive Approve-or-hold the way its users do and capture proof. The surfaces are the Telegram test group (a requester sends /request, the bot posts a card), the phone pairing page, and the G2 lens in the Even Hub simulator. Use it to prove a backend, bot or lens change in the running app, with simulator screenshots as evidence.
---

# Verify Approve-or-hold

The app has three parts that run on one machine for a check:

- the backend (`backend/src/main.ts`): HTTP on `127.0.0.1:8787`, and a Telegram long poll (`getUpdates`) on the test bot;
- the lens app (`app/`, vite on `5180`): the page the Even app WebView loads; on a phone it also shows the pairing page;
- the Even Hub simulator (`evenhub-simulator`, automation port `9898`): it loads the lens app and shows the 576 x 288 glasses frame.

Proof uses the real user path only: real Telegram messages to the test bot, the real pairing page, the real lens. There is no test-only backend endpoint, and none may be added for a check.

Rules for every live run:

- An agent never sends a Telegram message and never drives a Telegram account. A person (the operator) types every Telegram message. When a scene needs one, the agent asks for the exact text and the exact chat, then waits.
- The bot posts only in the test group and in the approver's private chat. Test data only: test vendors, test amounts, test accounts.
- The backend listens on `127.0.0.1` only. No tunnel, no LAN bind, no webhook.
- One simulator at a time on the machine: take `SIM.lock` first (Helpers). Never drive a simulator that another owner's lock covers.
- The operator's yes comes before each live start; record each start and stop wherever the operator keeps outward actions.
- Never open or print `.env`. Node reads it (`--env-file`). No log line may carry the pairing code or the bot token; the backend test `§8 no log line prints the pairing code or the bot token` guards this.

## Launch

Run each long-lived program as its own background command, one per call, and keep its PID. Do the steps in this order.

1. Dependencies. The backend needs only Node 24 (built-in `node:sqlite`). The app needs `app/node_modules`. In a git worktree with no `node_modules`, link the main checkout's folders instead of installing: `ln -s <main checkout>/app/node_modules app/node_modules` and `ln -s <main checkout>/node_modules node_modules` (both are ignored by git).
2. Lock: `node .claude/skills/verify/helpers/sim.mjs lock --owner "<who> <job>"`. It prints `lock taken: ...`, or waits up to 10 minutes while another owner holds it.
3. Webhook check, once before the first start: call the Bot API `getWebhookInfo` (read only) from a node script started with `--env-file`, and print only whether `result.url` is empty. If a webhook is set, stop: long polling cannot run, and someone else owns the bot.
4. Backend, with a fresh data folder outside the repo (`<run>` below):

   ```sh
   AOH_DB_PATH=<run>/aoh.sqlite AOH_REFUSALS_LOG=<run>/refusals.log \
     node --env-file=.env backend/src/main.ts > <run>/backend.log 2>&1
   ```

   Settings it reads (from `.env`): `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, `TELEGRAM_GROUP_CHAT_ID`, `TELEGRAM_APPROVER_USER_ID`, `TELEGRAM_TEST_TEAMMATE_USER_ID`; optional `AOH_PORT` (8787), `AOH_DB_PATH`, `AOH_REFUSALS_LOG`. Values set on the command line win over the file. Ready: `backend.log` has `"event":"http.listening","port":8787`, and `GET http://127.0.0.1:8787/api/lens` answers `200 {"paired":false,...}` on a fresh data folder.
5. Lens app: `cd app && VITE_AOH_BACKEND_URL=http://127.0.0.1:8787 ./node_modules/.bin/vite --port 5180 --strictPort --host 127.0.0.1`. Ready: `GET http://127.0.0.1:5180/` answers `200`.
6. Simulator: `evenhub-simulator --automation-port 9898 http://127.0.0.1:5180`. Ready: `GET http://127.0.0.1:9898/api/ping` answers `pong`, and the glasses frame shows `Not paired.` on a fresh data folder.

A fresh data folder means no paired device, no requests and no history. A scene that needs a paired lens starts with the pairing recipe (Drive).

Teardown is the Cleanup section.

## Doctor

Read only. Run it first, and again whenever something looks wrong:

```sh
node .claude/skills/verify/helpers/sim.mjs doctor
```

It checks Node 24, the simulator binary, whether a simulator answers on 9898, ffmpeg, `app/node_modules`, the clip setting and the lock holder. Exit 0 means no check failed.

For a live run, also check:

- `lsof -nP -iTCP:8787 -iTCP:5180 -iTCP:9898 -sTCP:LISTEN`: each port is owned by a PID you started, bound to `127.0.0.1`. A port owned by another process means another run is live: do not drive it.
- `GET http://127.0.0.1:8787/api/lens`: `200` with `paired` true or false. Without a device token it always says `paired: false`; that is not a fault.
- `backend.log`: no `"event":"telegram.fatal"` line (401, 403, 404 or 409 stops the poll: bad token, or another poller or webhook owns the bot) and no run of `"event":"telegram.retry"` lines.

## Drive

Lens input goes through the simulator: `node .claude/skills/verify/helpers/sim.mjs input <action> --owner "<who> <job>"` (`up`, `down`, `click`, `double_click`). A glasses frame: `sim.mjs shot <out.png> --owner "<who> <job>"`. Telegram steps come from the operator.

### Recipe: pair the lens (§8)

1. The lens shows `Not paired.`, and the simulator's phone page shows the form labelled `Pairing code from the bot (send /pair in a private chat)`, an input, and a `Pair` button.
2. Ask the operator: "Send `/pair` in the private chat with the test bot from the approver account, then type the six-digit code into the simulator phone page and press Pair." The bot answers `Pairing code: <6 digits>. Valid for 10 minutes. ...`. A `/pair` in the group is ignored on purpose.
3. The phone page shows `Paired. Check the glasses display. Test data only.` and the lens leaves `Not paired.` (the empty queue reads `0 pending.`). `backend.log` has `"kind":"pair_code"` and no code.
4. A wrong code shows `That code did not work. Send /pair to the bot for a new code.`; a second device shows `A device is already paired. Pairing is locked.`.

The page also takes `?code=<6 digits>` in its address once (`http://127.0.0.1:5180/?code=...` as the simulator URL); the code leaves the address bar at once. The first proved run used this path: the operator wrote the code to a private file, and the agent restarted only the simulator with the code read into a shell variable inside the command and the simulator output sent to `/dev/null`, so the code reached no output, log or commit. Typing into the form inside the simulator window is not proved yet.

### Recipe: /request to the card on the lens (first scene)

Needs a paired lens.

1. Ask the operator: "Send this in the test group from the test teammate account: `/request 7,800 USDC to Test Vendor A: Q4 hosting`". Only the configured requester (`TELEGRAM_TEST_TEAMMATE_USER_ID`) can request; another sender gets a `NOT_REQUESTER` reply.
2. The backend creates the request and the bot posts the card as a reply in the group: `backend.log` gets `"event":"intake.created","request_id":<n>` and `"event":"telegram.sent","chat_id":<group id>,"message_id":<m>`.
3. The lens long poll answers at once on the change: the glasses frame shows the card (amount `7,800 USDC`, payee `Test Vendor A`, reason `Q4 hosting`, the queue line). Take two frames a second apart; equal frames mean the screen settled.
4. Capture: `sim.mjs shot evidence/<run>/lens-card.png --owner "<who> <job>"`.

## Evidence

- Put proof files in `evidence/<run>/` in the repo, and add one row per file to `evidence/README.md`: file, run, what it shows (with the exact test data).
- Lens images come from `GET /api/screenshot/glasses` through `sim.mjs shot`: placed on black and scaled 2x. Use `--raw` for the RGBA frame.
- Capture the state before the action and the state after it (for the first scene: the lens before the request, then the lens card). One final screen alone is not proof.
- Check side effects next to the screen: the `backend.log` lines named in the recipe (request created, bot message sent to the group chat id), and `refusals.log` lines for any refusal. Quote the event names and ids in the evidence row; never paste a code or a token.
- The Telegram card itself is seen by the operator; a screenshot of it, if one is kept, shows only the test group and test accounts.
- `backend.log`, the data folder and `refusals.log` stay outside the repo (`<run>`). Only screenshots and the README rows go in.

## Cleanup

Kill only what you started, by the PID you kept (or stop the background command). Never kill by process name: another run may own a simulator or a dev server.

1. Stop the simulator, then vite, then the backend (SIGTERM; the backend closes its HTTP server and its store on SIGTERM).
2. Check the ports are free: `lsof -nP -iTCP:8787 -iTCP:5180 -iTCP:9898 -sTCP:LISTEN` prints nothing, and `sim.mjs doctor` says `no simulator at ...`.
3. Release the lock: `node .claude/skills/verify/helpers/sim.mjs unlock --owner "<who> <job>"`.
4. Record the stop where the start was recorded.
5. Delete `<run>` (data folder and logs) if you no longer need it. Never delete `evidence/`: the proof stays in the repo.

## Helpers

All in `.claude/skills/verify/helpers/`, Node 24, no dependencies:

```sh
node sim.mjs doctor                                    # read-only checks (Doctor)
node sim.mjs lock --owner "<who> <job>" [--wait ms]    # take SIM.lock at the root of the main checkout
node sim.mjs unlock --owner "<who> <job>"              # release it (only this owner's lock)
node sim.mjs input <action> --owner "<who> <job>"      # POST /api/input: up, down, click, double_click
node sim.mjs shot <out.png> --owner "<who> <job>" [--raw] [--scale 2]
node sim.mjs take <timeline.json> <outDir> --owner "<who> <job>"   # play inputs, keep each new frame
node sim.mjs render <takeDir> <out.mp4> [--clip file]  # frames over a clip, or over black
node sim.mjs --self-test [--out png]                   # stand-in backend + vite + simulator, one frame, under the lock
node --test sim.test.mjs                               # helper unit tests
```

`input`, `shot` and `take` refuse to run unless the lock is held by the same `--owner` (or `AOH_SIM_OWNER`). The lock is stale after 45 minutes; a stale lock is reported, never removed by the helper. `SIM_URL` changes the simulator address, `AOH_SIM_BIN` the simulator binary.

The feature map is in `features/README.md`.
