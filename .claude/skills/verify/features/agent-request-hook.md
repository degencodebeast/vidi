# Agent request through the hook

An agent asks for a spend through a signed call to `POST /hook/request`. The lens draws it as an L1 card from the same stored fields as the Telegram card. The approver decides like any other card.

## Trigger

A signed `POST /hook/request` from an agent (HMAC with the hook secret). The route is in the route table but not built in the backend yet.

## Screen

L1: the payee badge, the cap share, `<n> of <m>`, and in the body the amount, `to <payee>`, the reason and `agent: <agent name>, <time>`.

## Evidence

- App test: `app/test/screens.test.ts`: `lens agent card shows the same amount currency payee and reason as the Telegram card`
- Live hook call: none yet. `BAD_SIGNATURE` and `DUPLICATE_REQUEST_KEY` replay lines wait for the route.

## How to check

- Today only the lens drawing is checkable: run `node --test 'app/test/**/*.test.ts'`.
- When the route exists, send one signed call to `127.0.0.1:8787/hook/request`, then take a lens frame, and add the evidence.
